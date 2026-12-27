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
    if (/^(Optional)?MemberExpression$/.test(outer.type) && /^(then|catch|finally)$/.test(outer.property.name))
      continue
    if (/^(Optional)?CallExpression$/.test(outer.type) && /^(then|catch|finally)$/.test(calledName(outer) ?? ''))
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

const MAIN = /^src\/main\//
const RENDERER = /^src\/renderer\//
/** Main, but not the code that runs in a worker or a process of its own, which may take its time */
const MAIN_THREAD = /^src\/main\/(?!.*(?:-worker|-helper)\.ts$)/

export const rules: Rule[] = [
  {
    name: 'bounded-page-calls',
    instead:
      'A page that hangs never answers, and this waits for it for good. Put it in settleWithin (src/main/settle-within.ts) with a limit.',
    fixed: ['dbf01a82', '99ba2f62', 'dd8ed7e1'],
    files: MAIN,
    bad: [
      `async function f() { return await wc.executeJavaScript('1') }`,
      `async function f() { await this.dbg.sendCommand('Page.enable') }`,
      `async function f() { const x = (await wc.executeJavaScriptInIsolatedWorld(1, []).catch(() => null)) }`,
    ],
    good: [
      `async function f() { return await settleWithin(wc.executeJavaScript('1'), 500) }`,
      `function f() { void wc.executeJavaScript('1').catch(() => undefined) }`,
      `async function f() { await Promise.race([dbg.sendCommand('Page.enable'), timeout]) }`,
    ],
    find: (source) =>
      calls(source, /^(executeJavaScript(InIsolatedWorld)?|sendCommand)$/).filter(
        (node) => outcome(source, node) === 'awaited',
      ),
  },
  {
    name: 'bounded-requests',
    instead:
      'A server that takes the connection and never answers holds this for good. Pass `signal: AbortSignal.timeout(…)`.',
    fixed: [],
    files: MAIN,
    bad: [`net.fetch(url, { method: 'POST' })`, `fetch(url)`],
    good: [
      `net.fetch(url, { signal: AbortSignal.timeout(5000) })`,
      `net.fetch(url, { method: 'POST', signal })`,
      `fetch(url, options)`,
    ],
    find: (source) =>
      calls(source, /^fetch$/).filter((node) => {
        const options = node.arguments[1]
        if (!options) return true
        if (options.type !== 'ObjectExpression') return false
        return !options.properties.some(
          (property: Node) => property.type === 'SpreadElement' || property.key?.name === 'signal',
        )
      }),
  },
  {
    name: 'whole-writes',
    instead:
      'A crash or a full disk halfway leaves half a file here. Use writeFileAtomic (src/main/atomic-file.ts).',
    fixed: ['db31df77', 'ac5f5362', 'd1bb23e9'],
    files: MAIN,
    bad: [
      `await writeFile(file, text)`,
      `writeFileSync(file, JSON.stringify(value), { mode: 0o600 })`,
    ],
    good: [
      `await writeFileAtomic(file, text)`,
      `await writeFile(file, text, { flag: 'wx' })`,
      `await writeFile(temporary, text); await replaceFile(temporary, file)`,
      `await handle.writeFile(text)`,
    ],
    find: (source) =>
      /\/atomic-file\.ts$/.test(source.path)
        ? []
        : calls(source, /^writeFile(Sync)?$/).filter((node) => {
            if (node.callee.type !== 'Identifier') return false
            const [target, , options] = node.arguments
            if (options && /flag: 'wx'/.test(source.code(options))) return false
            return !/te?mp|staging/i.test(source.code(target))
          }),
  },
  {
    name: 'no-waiting-on-disk',
    instead:
      'This stops every window until the disk answers, and one that is gone never does. Use node:fs/promises; keep the Sync kind for quitting and for start-up.',
    fixed: ['330e0d3c', '6e91072d', 'e615408a'],
    files: MAIN_THREAD,
    bad: [`function f() { return existsSync(path) }`, `const f = () => fs.readdirSync(dir)`],
    good: [
      `async function f() { return await readFile(path) }`,
      `function flushSync() { writeSync(fd, text) }`,
      `flushPrefsSync()`,
    ],
    find: (source) =>
      calls(
        source,
        /^(access|copyFile|cp|exists|lstat|mkdir|mkdtemp|open|read|readFile|readdir|readlink|realpath|rename|rm|rmdir|stat|symlink|unlink|write|writeFile|execFile|exec|spawn)Sync$/,
      ).filter(
        (node) =>
          // A function named …Sync says so to whoever calls it, and that call is what's looked at.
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
    bad: [`const png = image.toPNG()`, `send(shot.toDataURL())`],
    good: [`const png = await pngOf(image)`, `const jpeg = image.toJPEG(80)`],
    find: (source) =>
      /\/png\.ts$/.test(source.path)
        ? []
        : calls(source, /^(toPNG|toDataURL)$/).filter((node) => node.callee.type !== 'Identifier'),
  },
  {
    name: 'checked-json',
    instead:
      'JSON.parse gives whatever the file or the other side holds, `null` included, and `as` believes it. Keep it `unknown` and check it (a type guard, or zod).',
    fixed: ['8a8bf40d', '2570dfa8'],
    files: /^src\//,
    bad: [
      `const saved = JSON.parse(text) as Prefs`,
      `const list: Manifest = JSON.parse(text)`,
      `const parsed: unknown = JSON.parse(text); const list = parsed as Recent[]`,
    ],
    good: [
      `const parsed: unknown = JSON.parse(text)`,
      `const parsed = JSON.parse(text) as Partial<Prefs> | null`,
      `const parsed: unknown = JSON.parse(text); const { root } = parsed as Record<string, unknown>`,
      `const list = parseList(JSON.parse(text))`,
    ],
    find(source) {
      // Every field still to be looked at, or a type that says it may not be there at all
      const open = (type: Node | undefined) =>
        !type || /^(unknown|any)$|\bunknown\b|\| null\b/.test(source.code(type))
      const found: Node[] = []
      const parsed = new Set<string>()
      for (const node of source.nodes) {
        if (calledName(node) === 'parse' && source.code(node.callee) === 'JSON.parse') {
          const outer = source.around(node)[0]
          if (outer?.type === 'TSAsExpression' && !open(outer.typeAnnotation)) found.push(node)
          if (outer?.type === 'VariableDeclarator') {
            const annotation = outer.id.typeAnnotation?.typeAnnotation
            if (annotation && !open(annotation)) found.push(node)
            else if (outer.id.type === 'Identifier') parsed.add(outer.id.name)
          }
        }
        if (
          node.type === 'TSAsExpression' &&
          node.expression.type === 'Identifier' &&
          parsed.has(node.expression.name) &&
          !open(node.typeAnnotation)
        )
          found.push(node)
      }
      return found
    },
  },
  {
    name: 'script-values',
    instead:
      'JSON is not quite JavaScript, and a value put in as text can end the script. Use scriptValue (src/main/script-value.ts) for each value in it.',
    fixed: ['2cb1f52f'],
    files: MAIN,
    bad: [
      'wc.executeJavaScript(`window.open(${JSON.stringify(menu)})`)',
      'const payload = JSON.stringify(menu); wc.executeJavaScript(`window.open(${payload})`)',
    ],
    good: [
      'wc.executeJavaScript(`window.open(${scriptValue(menu)})`)',
      'const payload = scriptValue(menu); wc.executeJavaScript(`window.open(${payload})`)',
      "wc.executeJavaScript('window.close()')",
    ],
    find(source) {
      const json = new Set(
        source.nodes
          .filter(
            (node) =>
              node.type === 'VariableDeclarator' &&
              node.init &&
              /^JSON\.stringify\(/.test(source.code(node.init)),
          )
          .map((node) => node.id.name),
      )
      return calls(source, /^executeJavaScript(InIsolatedWorld)?$/).filter((node) =>
        source.nodes.some(
          (inner) =>
            inner.type === 'TemplateLiteral' &&
            inner.start >= node.start &&
            inner.end <= node.end &&
            inner.expressions.some(
              (value: Node) =>
                /^JSON\.stringify\(/.test(source.code(value)) || json.has(value.name),
            ),
        ),
      )
    },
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
    ],
    find: (source) =>
      calls(source, /^(patch|setState|emit|send)$/).filter((node) =>
        source.nodes.some(
          (inner) =>
            inner.type === 'AwaitExpression' &&
            node.arguments.some((arg: Node) => inner.start >= arg.start && inner.end <= arg.end) &&
            !source
              .around(inner)
              .slice(0, source.around(inner).indexOf(node))
              .some(isFunction),
        ),
      ),
  },
  {
    name: 'live-windows',
    instead:
      'The window may be gone by now, and touching its page then throws. Check isDestroyed() on it first.',
    fixed: ['3c3259ef', '65039d9b'],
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
    name: 'closed-sessions',
    instead:
      'Electron lets every page of a new session read the clipboard, use the camera and more. Set its permission request, check and device handlers here too.',
    fixed: ['ffaf571d', '48970e03'],
    files: MAIN,
    bad: [`const ses = session.fromPartition('persist:x'); wc.loadURL(url)`],
    good: [
      `const ses = session.fromPartition('x')
       ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
       ses.setPermissionCheckHandler(() => false)
       ses.setDevicePermissionHandler(() => false)`,
    ],
    find: (source) =>
      ['setPermissionRequestHandler', 'setPermissionCheckHandler', 'setDevicePermissionHandler'].every(
        (handler) => source.text.includes(handler),
      )
        ? []
        : calls(source, /^fromPartition$/),
  },
  {
    name: 'both-slashes',
    instead:
      'Windows separates folders with a backslash, so this takes the whole path for one name. Use node:path, or split on /[\\\\/]/ where the path may come from another computer.',
    fixed: ['3f2c5597', 'cb8371de', '1636062d'],
    files: /^src\//,
    bad: [
      `const name = path.split('/').at(-1)`,
      `const inside = file.startsWith(root + '/')`,
      `const name = appDir.slice(appDir.lastIndexOf('/') + 1)`,
      `const absolute = cwd.startsWith('/')`,
    ],
    good: [
      `const name = basename(path)`,
      `const name = path.split(/[\\\\/]/).at(-1)`,
      `const first = url.pathname.split('/')[1]`,
      `const [provider] = model.split('/')`,
    ],
    find: (source) =>
      calls(source, /^(split|startsWith|endsWith|lastIndexOf|indexOf|includes)$/).filter((node) => {
        const on = node.callee.object
        if (!on || !node.arguments[0]) return false
        const asked = source.code(node.arguments[0])
        if (!/^'\/'$|\+ '\/'$|^`\$\{[^}]*\}\/`$/.test(asked)) return false
        const last = source.code(on).replace(/\?$/, '').split('.').at(-1) ?? ''
        return /^(\w*(path|file|dir|folder|root|cwd|home|location))$/i.test(last)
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
    name: 'still-with-reduced-motion',
    instead:
      'With Reduce Motion on the list goes and the length stays, so everything on it animates. Add `motion-reduce:transition-none`, or `motion-safe:` on the duration.',
    fixed: ['ccd9c644', 'e1233406'],
    files: RENDERER,
    bad: [`const c = 'motion-safe:transition-[margin] duration-200'`],
    good: [
      `const c = 'motion-safe:transition-[margin] motion-safe:duration-200'`,
      `const c = 'motion-safe:transition-[margin] duration-200 motion-reduce:transition-none'`,
    ],
    find: (source) =>
      source.nodes.filter((node) => {
        const names = (words(node) ?? '').split(/\s+/)
        return (
          names.some((name) => name.startsWith('motion-safe:transition')) &&
          names.some((name) => /^duration-/.test(name)) &&
          !names.includes('motion-reduce:transition-none')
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
    name: 'curly-quotes',
    instead: 'Gui’s own words use ’ and not a straight apostrophe.',
    fixed: ['295aaecd'],
    files: /^src\/(renderer|shared)\//,
    bad: [`const a = "Gui couldn't open it"`, `const a = <p>It's gone</p>`],
    good: [`const a = 'Gui couldn’t open it'`, `const a = "[data-x='y']"`],
    find: (source) =>
      source.nodes.filter((node) => /[a-z]'(s|t|re|ll|ve|d|m)\b/.test(words(node) ?? '')),
  },
]

const SKIP = new Set(['loc', 'start', 'end', 'comments', 'tokens', 'errors', 'extra'])

function readSource(path: string, text: string): Source {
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
export function check(path: string, text: string, using = rules): Finding[] {
  const wanted = using.filter((rule) => rule.files.test(path))
  if (!wanted.length) return []
  const source = readSource(path, text)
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
  const files = sourceFiles(join(root, 'src'))
  const findings = files.flatMap((file) =>
    check(relative(root, file).split(sep).join('/'), readFileSync(file, 'utf8')),
  )
  for (const { path, line, rule, message } of findings)
    console.error(`${path}:${line} ${rule}: ${message}`)
  if (findings.length) process.exitCode = 1
  else console.log(`${rules.length} guardrails hold across ${files.length} files.`)
}
