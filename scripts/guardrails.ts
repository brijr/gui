/**
 * Rules for mistakes Gui has already shipped once. Each one names a commit that fixed it, and has
 * code it must report and code it must not (tests/guardrails.test.ts runs both), so a rule can't
 * quietly stop working.
 *
 * Where a rule is wrong about a line, say why on the line above it:
 *   // guard-ok whole-writes: a new file in a folder nobody reads until it's renamed
 * A guard-ok that nothing needs any more fails the check too.
 *
 * What a type or a Biome rule can say belongs there instead. See docs/guardrails.md.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { parse } from '@babel/parser'

export interface Node {
  type: string
  start: number
  end: number
  loc: { start: { line: number } }
  // biome-ignore lint/suspicious/noExplicitAny: a syntax tree's fields differ by node type
  [key: string]: any
}

interface Source {
  path: string
  text: string
  nodes: Node[]
  /** Every node around `node`, the nearest first */
  around(node: Node): Node[]
  code(node: Node): string
  /** Whether another of Gui's own files, tests aside, does anything with this name */
  usedElsewhere(name: string): boolean
}

export interface Rule {
  name: string
  /** What to do instead, for whoever's change it stops */
  instead: string
  /** The commits that fixed what this would have stopped */
  fixed: string[]
  files: RegExp
  bad: string[]
  good: string[]
  find(source: Source): Node[]
}

const isFunction = (node: Node) =>
  /^(ArrowFunctionExpression|FunctionExpression|FunctionDeclaration|ObjectMethod|ClassMethod|ClassPrivateMethod)$/.test(
    node.type,
  )

/** `a.b.c()` → `c`; `c()` → `c` */
function calledName(node: Node): string | null {
  if (!/^(Optional)?CallExpression$|^NewExpression$/.test(node.type)) return null
  const { callee } = node
  if (callee.type === 'Identifier') return callee.name
  if (/^(Optional)?MemberExpression$/.test(callee.type) && !callee.computed)
    return callee.property.name ?? callee.property.id?.name ?? null
  return null
}

const calls = (source: Source, names: RegExp) =>
  source.nodes.filter((node) => names.test(calledName(node) ?? ''))

/** The code between `node` and the function it's in: awaited, returned, or handed to a call? */
function outcome(source: Source, node: Node): 'awaited' | 'other' {
  for (const outer of source.around(node)) {
    if (outer.type === 'AwaitExpression') return 'awaited'
    if (/^(TSAsExpression|TSNonNullExpression|ParenthesizedExpression)$/.test(outer.type)) continue
    // `x.catch(…)` settles whenever `x` does, so it waits as long.
    if (
      /^(Optional)?MemberExpression$/.test(outer.type) &&
      /^(then|catch|finally)$/.test(outer.property.name)
    )
      continue
    if (
      /^(Optional)?CallExpression$/.test(outer.type) &&
      /^(then|catch|finally)$/.test(calledName(outer) ?? '')
    )
      continue
    return 'other'
  }
  return 'other'
}

/** Text that ends up on screen or in class names: string literals, templates' text, JSX text */
function words(node: Node): string | null {
  if (node.type === 'StringLiteral' || node.type === 'JSXText') return node.value
  if (node.type === 'TemplateElement') return node.value.cooked ?? null
  return null
}

/** What `export function a`, `export class a` and `export const a` name; types aren't code. */
function exportedValues(node: Node): string[] {
  const made = node.type === 'ExportNamedDeclaration' ? node.declaration : null
  if (/^(Function|Class)Declaration$/.test(made?.type)) return [made.id.name]
  if (made?.type !== 'VariableDeclaration') return []
  return made.declarations.flatMap(({ id }: Node) => (id.type === 'Identifier' ? [id.name] : []))
}

/** Where a file does something with a name: importing one, or a field called the same, isn't that. */
function usedNames({ nodes, around }: Source): Map<string, number[]> {
  // `import * as chat` and `await import('./chat')` reach what a file exports as fields.
  const byField = nodes.some((node) => /^Import(NamespaceSpecifier|Expression)?$/.test(node.type))
  const names = new Map<string, number[]>()
  for (const node of nodes) {
    if (node.type !== 'Identifier' && node.type !== 'JSXIdentifier') continue
    const [outer] = around(node)
    if (outer?.type === 'ImportSpecifier' && outer.imported.name === outer.local.name) continue
    const field =
      (/^(Optional)?MemberExpression$/.test(outer?.type ?? '') && outer?.property === node) ||
      (outer?.type === 'ObjectProperty' && outer.key === node && !outer.shorthand)
    if (field && !outer?.computed && !byField) continue
    names.set(node.name, [...(names.get(node.name) ?? []), node.start])
  }
  return names
}

const within = (inner: Node, outer?: Node | null) =>
  !!outer && inner.start >= outer.start && inner.end <= outer.end

/** `mock.module('…/shared/platform', …)`, or a `process.platform` of its own */
function replacesPlatform(node: Node): boolean {
  if (node.type === 'AssignmentExpression') return node.left.property?.name === 'platform'
  const [first, second] = node.arguments ?? []
  if (calledName(node) === 'module') return /\/shared\/platform$/.test(first?.value)
  return calledName(node) === 'defineProperty' && second?.value === 'platform'
}

const MAIN = /^src\/main\//
const RENDERER = /^src\/renderer\//
/** Main, but not the code that runs in a worker or a process of its own, which may take its time */
const MAIN_THREAD = /^src\/main\/(?!.*(?:-worker|-helper)\.ts$)/

export const rules: Rule[] = [
  {
    name: 'bounded-page-calls',
    instead:
      'A page that hangs never answers, and this waits for it for good. Put it in within (src/main/web-session.ts) with a limit.',
    fixed: ['99ba2f62', 'f2dcae29'],
    files: MAIN,
    bad: [
      `async function f() { return await wc.executeJavaScript('1') }`,
      `async function f() { await this.dbg.sendCommand('Page.enable') }`,
      `async function f() { const x = (await wc.executeJavaScriptInIsolatedWorld(1, []).catch(() => null)) }`,
    ],
    good: [
      `async function f() { return await within(wc.executeJavaScript('1'), 500) }`,
      `function f() { void wc.executeJavaScript('1').catch(() => undefined) }`,
      `async function f() { await Promise.race([dbg.sendCommand('Page.enable'), timeout]) }`,
    ],
    find: (source) =>
      calls(source, /^(executeJavaScript(InIsolatedWorld)?|sendCommand)$/).filter(
        (node) => outcome(source, node) === 'awaited',
      ),
  },
  {
    name: 'whole-writes',
    instead:
      'A crash or a full disk halfway leaves half a file here, which can’t be read again. Use writeFileAtomic (src/main/atomic-file.ts).',
    fixed: ['c7388bde', 'dbf01a82', 'ac5f5362', 'db31df77'],
    files: MAIN,
    bad: [
      `await writeFile(file, JSON.stringify(value))`,
      `writeFileSync(file, \`\${JSON.stringify(value, null, 2)}\\n\`, { mode: 0o600 })`,
    ],
    good: [
      `await writeFileAtomic(file, JSON.stringify(value))`,
      `await writeFile(file, JSON.stringify(value), { flag: 'wx' })`,
      `await writeFile(picture, bytes)`,
    ],
    find: (source) =>
      calls(source, /^writeFile(Sync)?$/).filter((node) => {
        const [, content, options] = node.arguments
        return (
          content &&
          /^`?(\$\{)?JSON\.stringify\(/.test(source.code(content)) &&
          !(options && /flag: 'wx'/.test(source.code(options)))
        )
      }),
  },
  {
    name: 'ends-pages-itself',
    instead:
      'Asked by Chromium, a page on Linux crashes itself, and is there until the system has saved a dump of it: minutes, with systemd’s. End its process first, with endOwnProcess(wc.getOSProcessId()) (src/main/process.ts).',
    fixed: ['0e8a2667'],
    files: MAIN,
    bad: [
      `function end(wc) { wc.forcefullyCrashRenderer() }`,
      `function end(wc) { wc.forcefullyCrashRenderer(); endOwnProcess(wc.getOSProcessId()) }`,
      `function other(wc) { endOwnProcess(wc.getOSProcessId()) }\nfunction end(wc) { wc.forcefullyCrashRenderer() }`,
    ],
    good: [
      `function end(wc) { endOwnProcess(wc.getOSProcessId()); wc.forcefullyCrashRenderer() }`,
      `watch({ revive: () => { if (IS_LINUX) endOwnProcess(wc.getOSProcessId())\nwc.forcefullyCrashRenderer() } })`,
    ],
    find: (source) =>
      calls(source, /^forcefullyCrashRenderer$/).filter((node) => {
        const inside = source.around(node).find(isFunction)
        return !calls(source, /^endOwnProcess$/).some(
          (end) => end.start < node.start && within(end, inside),
        )
      }),
  },
  {
    name: 'no-waiting-on-programs',
    instead:
      'This stops every window until the program ends. Use execFile (src/main/process.ts); keep the Sync kind for quitting, in a function named …Sync.',
    fixed: ['ac5f5362', 'e615408a'],
    files: MAIN_THREAD,
    bad: [`function table() { return execFileSync('/bin/ps', args, options) }`],
    good: [
      `function tableSync() { return execFileSync('/bin/ps', args, options) }`,
      `execFile('/bin/ps', args, options, done)`,
    ],
    find: (source) =>
      calls(source, /^(execFile|exec|spawn)Sync$/).filter(
        (node) =>
          // A function named …Sync says so to whoever calls it.
          !source.around(node).some((outer) => {
            const name =
              outer.id?.name ?? (isFunction(outer) && outer.key ? outer.key.name : undefined)
            return typeof name === 'string' && /Sync$/.test(name)
          }),
      ),
  },
  {
    name: 'no-encoding-on-main',
    instead:
      'Making a PNG of a page holds up every window for up to half a second. Use pngOf (src/main/png.ts), which does it on another thread, or toJPEG.',
    fixed: ['5dabd138', '372b1cff'],
    files: MAIN_THREAD,
    bad: [`const png = image.toPNG()`],
    good: [`const png = await pngOf(image)`, `const jpeg = image.toJPEG(80)`],
    find: (source) =>
      /\/png\.ts$/.test(source.path)
        ? []
        : calls(source, /^toPNG$/).filter((node) => node.callee.type !== 'Identifier'),
  },
  {
    name: 'no-await-in-update',
    instead:
      'What was checked before this may no longer hold once the wait is over (the project closed, another took its place). Wait first, check stillCurrent, then update.',
    fixed: ['c6eb62f2'],
    files: /^src\//,
    bad: [
      `this.patch({ project, branch: await branchStatus(root) })`,
      `useChat.setState({ models: await load() })`,
    ],
    good: [
      `const branch = await branchStatus(root); if (current()) this.patch({ branch })`,
      `this.patch({ load: async () => { await go() } })`,
      `setState(await load())`,
    ],
    find: (source) =>
      calls(source, /^(patch|setState)$/).filter((node) =>
        source.nodes.some((inner) => {
          if (inner.type !== 'AwaitExpression' || inner.start < node.start || inner.end > node.end)
            return false
          const between = source.around(inner).slice(0, source.around(inner).indexOf(node))
          return (
            between.some((outer) => outer.type === 'ObjectExpression') && !between.some(isFunction)
          )
        }),
      ),
  },
  {
    name: 'live-windows',
    instead:
      'The window may be gone by now, and touching its page then throws. Check isDestroyed() on it first.',
    fixed: ['3c3259ef'],
    files: MAIN,
    bad: [
      `const capture = (event) => win.webContents.send('voice', event)`,
      `const host = { capture: (event) => sendCapture(this.host.win.webContents, event) }`,
    ],
    good: [
      `const capture = (event) => { if (!win.isDestroyed()) win.webContents.send('voice', event) }`,
      `const capture = (event) => { if (win.isDestroyed()) return; win.webContents.send('voice', event) }`,
      `if (live(win)) win.webContents.send('voice', event)`,
    ],
    find: (source) =>
      calls(source, /./).filter((node) => {
        const sends =
          calledName(node) === 'send' &&
          node.callee.object &&
          /\.webContents$/.test(source.code(node.callee.object))
        const hands =
          node.type === 'CallExpression' &&
          /^send/i.test(calledName(node) ?? '') &&
          node.arguments.some((arg: Node) => /\.webContents$/.test(source.code(arg)))
        if (!sends && !hands) return false
        const inside = source.around(node).find(isFunction)
        const before = source.text.slice(inside?.start ?? 0, node.start)
        return !/isDestroyed\(\)|\blive\(/.test(before)
      }),
  },
  {
    name: 'views-and-the-keyboard',
    instead:
      'Electron gives a view the keyboard whenever a page loads in it, even out of sight, and Gui’s shortcuts are dead then. Say focusOnNavigation: false, or true for a page that should have it.',
    fixed: ['636d04da'],
    files: MAIN,
    bad: [
      `const view = new WebContentsView()`,
      `const view = new WebContentsView({ webPreferences: { preload: PRELOAD, sandbox: true } })`,
    ],
    good: [
      `const view = new WebContentsView({ webPreferences: { sandbox: true, focusOnNavigation: false } })`,
      `const view = new WebContentsView({ webPreferences: { sandbox: true, focusOnNavigation: true } })`,
      `const strip = new WebContentsView({ webContents: contents })`,
    ],
    find: (source) =>
      calls(source, /^WebContentsView$/).filter((node) => {
        const [options] = node.arguments
        return !/\b(focusOnNavigation|webContents):/.test(options ? source.code(options) : '')
      }),
  },
  {
    name: 'both-slashes',
    instead:
      'Windows separates folders with a backslash, so this takes a whole path for one name, or a full path for a short one. Use node:path, or allow both: /[\\\\/]/.',
    fixed: ['cb8371de', '45b13624', '049a7612'],
    files: /^src\//,
    bad: [
      `const name = path.split('/').at(-1)`,
      `const name = root.split('/').filter(Boolean).at(-1) ?? root`,
      `const name = appDir.slice(appDir.lastIndexOf('/') + 1)`,
      `const absolute = cwd.startsWith('/')`,
    ],
    good: [
      `const name = basename(path)`,
      `const name = path.split(/[\\\\/]/).at(-1)`,
      `const first = url.pathname.split('/')[1]`,
      `const model = id.split('/').at(-1)`,
      `const absolute = path.startsWith('/') || /^[a-z]:[\\\\/]/i.test(path)`,
    ],
    find: (source) =>
      calls(source, /^(split|startsWith|lastIndexOf)$/).filter((node) => {
        const on = node.callee.object
        if (!on || !node.arguments[0] || source.code(node.arguments[0]) !== "'/'") return false
        const last = source.code(on).replace(/\?$/, '').split('.').at(-1) ?? ''
        if (!/^\w*(path|file|dir|folder|root|cwd|home|location)$/i.test(last)) return false
        // The rest of the statement: does it take the last part, and does it know of `\\`?
        const outer = source.around(node)
        const whole =
          outer.find((around) => /(Statement|Declaration|Declarator)$/.test(around.type)) ?? node
        const code = source.code(whole)
        if (code.includes('\\\\') || /\bwin(dows|32)\b/i.test(code)) return false
        return (
          calledName(node) !== 'split' ||
          /^\.(filter\(Boolean\)\.)?(at\(-1\)|pop\(\))/.test(
            source.text.slice(node.end).replace(/^\s*\./, '.'),
          )
        )
      }),
  },
  {
    name: 'visible-focus',
    instead:
      'In Tailwind 4 `outline-none` keeps the outline off whatever width it gets later, so the keyboard’s ring never shows. Drop `outline-none`, or add `focus-visible:outline-solid`.',
    fixed: ['73491250'],
    files: RENDERER,
    bad: [`const c = 'rounded outline-none focus-visible:outline-2'`],
    good: [
      `const c = 'rounded focus-visible:outline-2'`,
      `const c = 'outline-none focus-visible:ring-2'`,
      `const c = 'outline-none focus-visible:outline-2 focus-visible:outline-solid'`,
    ],
    find: (source) =>
      source.nodes.filter((node) => {
        const names = (words(node) ?? '').split(/\s+/)
        return (
          names.includes('outline-none') &&
          names.some((name) => /^focus-visible:outline-\d/.test(name)) &&
          !names.includes('focus-visible:outline-solid')
        )
      }),
  },
  {
    name: 'scrolls-its-hidden-words',
    instead:
      'Words only a screen reader gets are placed by the nearest positioned element. A scrolling box that isn’t one doesn’t hold them: they lie as far down as its whole content is long, and stretch what’s around it. Add `relative` to the box.',
    // Came with its fix: the changed lines on a permission card, whose Allow a long edit pushed away.
    fixed: [],
    files: RENDERER,
    bad: [
      `const a = <ul className="max-h-40 overflow-y-auto"><li><span className="sr-only">Added</span></li></ul>`,
      `const a = <div className={cn('overflow-auto', wide && 'w-full')}>{rows.map((r) => <b className={r.on ? 'sr-only' : ''} />)}</div>`,
      `const a = <section className="overflow-y-scroll"><PathText path={path} /></section>`,
    ],
    good: [
      `const a = <ul className="relative max-h-40 overflow-y-auto"><li><span className="sr-only">Added</span></li></ul>`,
      `const a = <ul className="overflow-y-auto"><li className="relative"><span className="sr-only">Added</span></li></ul>`,
      `const a = <ul className="overflow-y-auto"><li>Added</li></ul>`,
      `const a = <div className="overflow-y-auto"><p>Added</p></div>; const b = <p className="sr-only">Added</p>`,
    ],
    find: (source) => {
      const elements = source.nodes.filter((node) => node.type === 'JSXElement')
      const within = (node: Node, outer: Node) => node.start >= outer.start && node.end <= outer.end
      const classes = new Map(
        elements.map((element) => {
          const attribute = element.openingElement.attributes.find(
            (each: Node) => each.type === 'JSXAttribute' && each.name.name === 'className',
          )
          const strings = attribute
            ? source.nodes.filter((node) => within(node, attribute) && words(node) !== null)
            : []
          return [element, strings] as const
        }),
      )
      const has = (element: Node, name: RegExp) =>
        classes
          .get(element)
          ?.find((node) => (words(node) ?? '').split(/\s+/).some((each) => name.test(each)))
      const holds = (element: Node) => has(element, /^(relative|absolute|fixed|sticky)$/)
      return elements.flatMap((hidden) => {
        // PathText and ChangeMark have such words in them.
        if (
          !has(hidden, /^sr-only$/) &&
          !/^(PathText|ChangeMark)$/.test(source.code(hidden.openingElement.name))
        )
          return []
        for (const outer of source.around(hidden)) {
          if (outer.type !== 'JSXElement') continue
          if (holds(outer)) break
          const scrolls = has(outer, /^overflow-([xy]-)?(auto|scroll)$/)
          if (scrolls) return [scrolls]
        }
        return []
      })
    },
  },
  {
    name: 'no-spinning-cursor',
    instead:
      'The spinning cursor over a whole area reads as a hang. Show the work on the control that started it: Button’s `pending`.',
    fixed: ['3a99e441'],
    files: /^src\/renderer\/src\/(?!components\/ui\/button\.tsx$)/,
    bad: [
      `const c = busy ? 'cursor-progress' : 'cursor-default'`,
      `const c = 'fixed inset-0 data-busy:cursor-wait'`,
    ],
    good: [`const c = 'cursor-crosshair'`],
    find: (source) =>
      source.nodes.filter((node) => /\bcursor-(progress|wait)\b/.test(words(node) ?? '')),
  },
  {
    name: 'native-colors',
    instead:
      'A color written here stays as it is when the theme changes. Use surfaceColor() (theme.ts) or a color of src/shared/theme.ts.',
    fixed: ['4335770e'],
    // templates.ts writes the user's own files, which have no theme of Gui's.
    files: /^src\/main\/(?!templates\.ts$)/,
    bad: [`new BrowserWindow({ backgroundColor: dark ? '#141414' : '#f5f5f4' })`],
    good: [
      `new BrowserWindow({ backgroundColor: surfaceColor() })`,
      `view.setBackgroundColor('#00000000')`,
    ],
    find: (source) =>
      source.nodes.filter(
        (node) => node.type === 'StringLiteral' && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(node.value),
      ),
  },
  {
    name: 'still-with-reduced-motion',
    instead:
      'With Reduce Motion on the list goes and the length stays, so everything on it animates. Add `motion-reduce:transition-none`, or `motion-safe:` on the duration.',
    fixed: ['ccd9c644'],
    files: RENDERER,
    bad: [
      `const c = 'motion-safe:transition-[margin] duration-200'`,
      `const c = cn('motion-safe:transition-[margin]', open ? 'duration-200' : 'duration-(--motion-pop)')`,
    ],
    good: [
      `const c = 'motion-safe:transition-[margin] motion-safe:duration-200'`,
      `const c = 'motion-safe:transition-[margin] duration-200 motion-reduce:transition-none'`,
      `const c = cn('motion-safe:transition-[margin]', 'motion-reduce:transition-none', 'duration-200')`,
    ],
    find: (source) =>
      source.nodes.filter((node) => {
        const names = (words(node) ?? '').split(/\s+/)
        if (!names.some((name) => name.startsWith('motion-safe:transition'))) return false
        // With the other classes of the same cn(…)
        const list = source.around(node).find((outer) => calledName(outer) === 'cn')
        const all = list
          ? source.nodes
              .filter((inner) => inner.start >= list.start && inner.end <= list.end)
              .flatMap((inner) => (words(inner) ?? '').split(/\s+/))
          : names
        return (
          all.some((name) => /^duration-/.test(name)) &&
          !all.includes('motion-reduce:transition-none')
        )
      }),
  },
  {
    name: 'live-store-reads',
    instead:
      'This reads the store once, as the component happens to draw, and never again when it changes. Use the hook: `useX((s) => s.field)`.',
    fixed: ['a12a5dfc'],
    files: /^src\/renderer\/.*\.tsx$/,
    bad: [`const Bar = () => <button disabled={useShip.getState().busy}>Update</button>`],
    good: [
      `const Bar = () => { const busy = useShip((s) => s.busy); return <button disabled={busy} /> }`,
      `const Bar = () => <button onClick={() => useShip.getState().open()} />`,
    ],
    find: (source) =>
      calls(source, /^getState$/).filter((node) => {
        const outer = source.around(node)
        const attribute = outer.findIndex((around) => around.type === 'JSXExpressionContainer')
        return attribute >= 0 && !outer.slice(0, attribute).some(isFunction)
      }),
  },
  {
    name: 'composing-keys',
    instead:
      'Esc also cancels a word being composed in Chinese, Japanese or Korean, and there it’s the input method’s. Leave it alone while event.isComposing (event.nativeEvent.isComposing in React).',
    fixed: ['b9cffa3c'],
    files: /^src\/(renderer|preload)\//,
    bad: [
      `const onKeyDown = (event) => { if (event.key === 'Escape') close() }`,
      `const onKeyDown = (event) => { if (event.key !== 'Escape') return; close() }`,
      `const onKeyDown = (event) => { if (event.key === 'Enter' && !event.isComposing) save(); else if (event.key === 'Escape') close() }`,
      `const onKeyDown = (event) => { if (event.key === 'Enter' && !event.isComposing) return save(); if (matchesShortcut(event, 'closeFind')) close() }`,
    ],
    good: [
      `const onKeyDown = (event) => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) close() }`,
      `const onKeyDown = (event) => { if (event.key !== 'Escape' || event.isComposing) return; close() }`,
      `const onKeyDown = (event) => { if (event.isComposing) return; if (event.key === 'Escape') close() }`,
      `const onKeyDown = (event) => { if (event.key === 'Enter') save() }`,
    ],
    find(source) {
      const composing = source.nodes.filter(({ name }) => name === 'isComposing')
      return source.nodes.filter((node) => {
        const cancels =
          (node.type === 'BinaryExpression' &&
            node.left.property?.name === 'key' &&
            node.right.value === 'Escape') ||
          (calledName(node) === 'matchesShortcut' && node.arguments[1]?.value === 'closeFind')
        if (!cancels) return false
        const outer = source.around(node)
        const handler = outer.find(isFunction)
        return !composing.some((word) => {
          if (!within(word, handler)) return false
          const asked = source.around(word)
          const test = asked.find(({ type }) => type === 'IfStatement')
          if (!within(word, test?.test)) return false
          // `if (event.isComposing) return` before it, or in the same condition
          const leaves = !asked.some((at) => at.type === 'UnaryExpression' && within(at, test))
          return within(node, test?.test) || (leaves && word.end < node.start)
        })
      })
    },
  },
  {
    name: 'used-outside-tests',
    instead:
      'Nothing but tests uses this, so whatever it fixed or did isn’t in Gui any more. Call it where it belongs, or delete it with its tests.',
    fixed: ['9ea371a2', '53148dfa', '68f80126'],
    files: /^src\//,
    bad: [
      `export function whenPictured(win) { win.once('ready-to-show', show) }`,
      `export const retry = () => setTimeout(() => retry(), 10)`,
    ],
    good: [
      `export function whenPictured(win) {}\nwhenPictured(window)`,
      `export const LIMIT = 3\nexport type Limit = typeof LIMIT`,
      `export interface Unused { a: string }`,
    ],
    find(source) {
      const used = usedNames(source)
      return source.nodes.filter((node) =>
        exportedValues(node).some(
          (name) =>
            !source.usedElsewhere(name) &&
            !used.get(name)?.some((at) => at < node.start || at >= node.end),
        ),
      )
    },
  },
  {
    name: 'platform-in-its-own-process',
    instead:
      'Test files share one process, and what this loads stays: the files after it get constants worked out for the pretended system. Put the cases in tests/fast and run them in a process of their own, as tests/wsl-start.test.ts does.',
    fixed: ['14218ee6'],
    // Those in the folders under it run in a process of their own.
    files: /^tests\/[^/]+$/,
    bad: [
      `mock.module('../src/shared/platform', windows)\nconst os = await import('../src/main/os')`,
      `Object.defineProperty(process, 'platform', { value: 'win32' })\nrequire('../src/main/os')`,
      `const pretend = () => mock.module('../src/shared/platform', windows)\npretend()\nawait import('../src/main/os')`,
      `beforeEach(() => mock.module('../src/shared/platform', windows))\ntest('a', async () => { await import('../src/main/os') })`,
    ],
    good: [
      `const os = await import('../src/main/os')\nbeforeEach(() => mock.module('../src/shared/platform', windows))`,
      `const pretend = () => mock.module('../src/shared/platform', windows)\nconst os = await import('../src/main/os')\nbeforeEach(() => pretend())`,
      `mock.module('node-pty', pty)\nconst os = await import('../src/main/os')`,
    ],
    find(source) {
      const replaced = source.nodes.filter(replacesPlatform)
      // `pretend()`, for a function that does it
      const pretends = replaced.flatMap((node) =>
        source.around(node).flatMap((outer) => outer.id?.name ?? []),
      )
      // In no function: done as the file loads, in this order. The rest is for the tests to do.
      const first = (node: Node) => !source.around(node).some(isFunction)
      const early = [
        ...replaced,
        ...source.nodes.filter((node) => pretends.includes(calledName(node))),
      ].filter(first)
      return source.nodes.filter((node) => {
        const loads = node.callee?.type === 'Import' || calledName(node) === 'require'
        if (!loads || !/^.\.\.?\//.test(source.code(node.arguments[0]))) return false
        return first(node) ? early.some(({ start }) => start < node.start) : replaced.length > 0
      })
    },
  },
  {
    name: 'curly-quotes',
    instead: 'Gui’s own words use ’ and not a straight apostrophe.',
    fixed: ['d638278a', '295aaecd'],
    // Not the board's shaders, whose comments are part of a string
    files: /^src\/(renderer\/(?!src\/board\/gl\/)|shared\/)/,
    bad: [`const a = "Gui couldn't open it"`, `const a = <p>It's gone</p>`],
    good: [`const a = 'Gui couldn’t open it'`, `const a = "[data-x='y']"`],
    find: (source) =>
      source.nodes.filter((node) => /[a-z]'(s|t|re|ll|ve|d|m)\b/.test(words(node) ?? '')),
  },
]

const SKIP = new Set(['loc', 'start', 'end', 'comments', 'tokens', 'errors', 'extra'])

function readSource(path: string, text: string, usedElsewhere: Source['usedElsewhere']): Source {
  const nodes: Node[] = []
  const parents = new Map<Node, Node | null>()
  const visit = (value: unknown, parent: Node | null) => {
    if (Array.isArray(value)) for (const item of value) visit(item, parent)
    else if (value && typeof value === 'object') {
      const node = value as Node
      const isNode = typeof node.type === 'string'
      if (isNode) {
        nodes.push(node)
        parents.set(node, parent)
      }
      for (const key of Object.keys(node))
        if (!SKIP.has(key)) visit(node[key], isNode ? node : parent)
    }
  }
  visit(parse(text, { sourceType: 'module', plugins: ['typescript', 'jsx'] }).program, null)
  return {
    path,
    text,
    nodes,
    around(node) {
      const outer: Node[] = []
      for (let at = parents.get(node); at; at = parents.get(at)) outer.push(at)
      return outer
    },
    code: (node) => text.slice(node.start, node.end),
    usedElsewhere,
  }
}

export interface Finding {
  rule: string
  path: string
  line: number
  message: string
}

const EXCUSE = /^\s*\/\/ guard-ok ([\w-]+)(?::[ \t]*(\S.*))?/

/** What `rules` say about one file. `path` is relative to the repo, with `/`. */
export function check(
  path: string,
  text: string,
  using = rules,
  usedElsewhere: Source['usedElsewhere'] = () => false,
): Finding[] {
  const wanted = using.filter((rule) => rule.files.test(path))
  if (!wanted.length) return []
  const source = readSource(path, text, usedElsewhere)
  const lines = text.split('\n')
  const findings: Finding[] = []
  const used = new Set<number>()
  for (const rule of wanted) {
    for (const line of new Set(rule.find(source).map((node) => node.loc.start.line))) {
      // The line above, past other excuses for the same line
      let at = line - 1
      while (at > 0 && EXCUSE.test(lines[at - 1]) && EXCUSE.exec(lines[at - 1])?.[1] !== rule.name)
        at--
      if (EXCUSE.exec(lines[at - 1] ?? '')?.[1] === rule.name) used.add(at)
      else findings.push({ rule: rule.name, path, line, message: rule.instead })
    }
  }
  lines.forEach((line, index) => {
    const [, name, reason] = EXCUSE.exec(line) ?? []
    if (!name) return
    const at = { rule: name, path, line: index + 1 }
    if (!using.some((rule) => rule.name === name))
      findings.push({ ...at, message: 'No rule has this name.' })
    else if (!reason) findings.push({ ...at, message: 'Say why this is fine, after a colon.' })
    else if (!used.has(index + 1))
      findings.push({ ...at, message: 'Nothing here needs this guard-ok any more; remove it.' })
  })
  return findings
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.tsx?$/.test(entry.name) ? [path] : []
  })
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..')
  const read = (folder: string) =>
    sourceFiles(join(root, folder)).map((file) => ({
      path: relative(root, file).split(sep).join('/'),
      text: readFileSync(file, 'utf8'),
    }))
  const files = read('src')
  const usedIn = new Map<string, Set<string>>()
  // The build's scripts, the accounts worker and the site use some of src too.
  for (const { path, text } of [...files, ...['scripts', 'accounts/src', 'www/src'].flatMap(read)])
    for (const name of usedNames(readSource(path, text, () => false)).keys())
      usedIn.set(name, (usedIn.get(name) ?? new Set()).add(path))
  const checked = [...files, ...read('tests')]
  const findings = checked.flatMap(({ path, text }) =>
    check(path, text, rules, (name) => [...(usedIn.get(name) ?? [])].some((user) => user !== path)),
  )
  for (const { path, line, rule, message } of findings)
    console.error(`${path}:${line} ${rule}: ${message}`)
  if (findings.length) process.exitCode = 1
  else console.log(`${rules.length} guardrails hold across ${checked.length} files.`)
}
