import { dirname, join, posix } from 'node:path'
import type { ProjectInfo } from '../shared/types'
import {
  binName,
  type PackageJson,
  readPackageJson,
  realRelative,
  WORKSPACE_FLAG,
  wrappedBy,
} from './project'

/** A program that starting the project runs, and the folder it runs in ('' for the root). */
export interface StartProgram {
  dir: string
  bin: string
}

/** The project writes its scripts: a crafted one is followed only so far. */
const MAX_SCRIPT = 4000
const MAX_DEPTH = 6
const MAX_PROGRAMS = 20

/** Programs whose package has another name. */
const PACKAGE_OF: Record<string, string> = {
  craco: '@craco/craco',
  docusaurus: '@docusaurus/core',
  dotenv: 'dotenv-cli',
  dotenvx: '@dotenvx/dotenvx',
  eleventy: '@11ty/eleventy',
  ng: '@angular/cli',
  nuxi: 'nuxt',
  'react-router': '@react-router/dev',
  remix: '@remix-run/dev',
  rsbuild: '@rsbuild/core',
  'run-p': 'npm-run-all',
  'run-s': 'npm-run-all',
  tsc: 'typescript',
  'vue-cli-service': '@vue/cli-service',
}
export const packageOf = (bin: string) => PACKAGE_OF[bin] ?? bin

/**
 * The programs of packages that the project's start command leads to, followed through the
 * scripts it runs, into the folders it runs them in (`cd client && npm run dev`). What Gui can't
 * follow (a monorepo runner's tasks, a shell variable) is left out.
 */
export async function startPrograms(project: ProjectInfo): Promise<StartProgram[]> {
  const { root, custom } = project
  const found: StartProgram[] = []
  const followed = new Set<string>()

  const add = (dir: string, word = '') => {
    const bin = binName(word)
    if (!/^[\w@.-]+$/.test(bin) || found.length >= MAX_PROGRAMS) return
    if (!found.some((each) => each.dir === dir && each.bin === bin)) found.push({ dir, bin })
  }
  /** A folder a script names, from `dir`; null outside the project, or when only a shell knows. */
  const enter = async (dir: string, path = '') => {
    if (!path || /[$`~*?]/.test(path)) return null
    const to = posix.normalize(posix.join(dir, path.replaceAll('\\', '/'))).replace(/\/$/, '')
    if (to === '.') return ''
    if (/^(?:\/|\.\.(?:\/|$)|[a-z]:)/i.test(to) || /^(?:\/|[a-z]:)/i.test(path)) return null
    return (await realRelative(root, join(root, to))) === null ? null : to
  }
  const runScript = async (dir: string, name: string, pkg: PackageJson | null, depth: number) => {
    const body = pkg?.scripts?.[name]
    if (typeof body !== 'string' || followed.has(`${dir}\0${name}`)) return
    followed.add(`${dir}\0${name}`)
    await follow(body, dir, depth + 1)
  }
  /** Scripts by name, with the `dev:*` that npm-run-all and concurrently take */
  const runScripts = async (dir: string, names: string[], depth: number) => {
    const pkg = await readPackageJson(join(root, dir))
    for (const name of names) {
      const start = /^([^*]+)\*+$/.exec(name)?.[1]
      const all = start
        ? Object.keys(pkg?.scripts ?? {}).filter((s) => s.startsWith(start))
        : [name]
      for (const each of all.slice(0, MAX_PROGRAMS)) await runScript(dir, each, pkg, depth)
    }
  }

  const follow = async (script: string, from: string, depth: number): Promise<void> => {
    if (script.length > MAX_SCRIPT || depth > MAX_DEPTH) return
    let dir = from
    const outer: string[] = []
    for (const step of steps(script)) {
      if (step === '(') outer.push(dir)
      else if (step === ')') dir = outer.pop() ?? from
      else if (step[0] === 'cd') {
        const to = await enter(dir, step[1])
        if (to === null) return
        dir = to
      } else await run(step, dir, depth)
    }
  }

  const run = async (words: string[], dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) return
    const [first = '', ...rest] = words
    const name = binName(first)
    if (/^(?:env|cross-env|dotenv|dotenvx|doppler)$/.test(name)) {
      add(dir, name)
      const inner = wrappedBy(words)
      return inner ? run(inner, dir, depth + 1) : undefined
    }
    if (/^(?:npx|bunx|pnpx)$/.test(name)) return add(dir, wrappedBy(words)?.[0])
    if (/^(?:npm|pnpm|yarn|bun)$/.test(name)) return runWith(name, rest, dir, depth)
    add(dir, name)
    const args = rest.filter((word) => !word.startsWith('-'))
    if (/^(?:npm-run-all2?|run-p|run-s)$/.test(name)) return runScripts(dir, args, depth)
    if (name !== 'concurrently') return
    // Each argument is a command of its own, or a script's name after `npm:`.
    for (const arg of args) {
      const script = /^(?:npm|pnpm|yarn|bun|node):(.+)$/.exec(arg)?.[1]
      if (script) await runScripts(dir, [script], depth)
      else if (arg.includes(' ')) await follow(arg, dir, depth + 1)
    }
  }

  /** `npm run dev --prefix client`, `pnpm -C client dev`, `yarn vite` */
  const runWith = async (manager: string, args: string[], from: string, depth: number) => {
    let dir: string | null = from
    const words: string[] = []
    for (let i = 0; i < args.length && dir !== null; i++) {
      const arg = args[i] ?? ''
      if (arg === '--') break
      // Another package's, by a name or a filter Gui doesn't look up
      if (WORKSPACE_FLAG.test(arg) || arg === 'workspace' || arg === 'workspaces') return
      const [flag = '', value] = arg.split('=')
      if (/^(?:--prefix|-C|--dir|--cwd)$/.test(flag)) dir = await enter(dir, value ?? args[++i])
      else if (!arg.startsWith('-')) words.push(arg)
      // Only npm takes its own flags after the script's name; the rest hand them to the script.
      if (manager !== 'npm' && words.length > 0 && words.at(-1) !== 'run') break
    }
    if (dir === null) return
    const named = words[0] === 'run' || words[0] === 'run-script'
    const [script = '', next] = named ? words.slice(1) : words
    if (!named && /^(?:exec|x|dlx)$/.test(script))
      return add(dir, next ?? args.slice(args.indexOf(script) + 1).find((a) => !a.startsWith('-')))
    const pkg = await readPackageJson(join(root, dir))
    if (typeof pkg?.scripts?.[script] === 'string') {
      // `npm dev` isn't a thing; `npm start` is.
      if (named || manager !== 'npm' || script === 'start') await runScript(dir, script, pkg, depth)
    } else if (manager !== 'npm') add(dir, script)
  }

  const command = custom?.mode === 'attach' ? null : (custom?.command ?? project.devScript)
  if (command) await follow(command, project.appDir ?? '', 0)
  return found
}

/**
 * A script's commands as words, with quotes and leading `VAR=value`s dropped, and the brackets
 * around a group of them. One after `||` only runs when the one before it fails, so it's skipped.
 */
export function steps(script: string): (string[] | '(' | ')')[] {
  const found: (string[] | '(' | ')')[] = []
  let words: string[] = []
  let word: string | null = null
  let quote = ''
  let skip = false
  const endWord = () => {
    if (word !== null && !(words.length === 0 && /^\w+=/.test(word))) words.push(word)
    word = null
  }
  const endCommand = () => {
    endWord()
    if (words.length > 0 && !skip) found.push(words)
    words = []
    skip = false
  }
  for (let i = 0; i < script.length; i++) {
    const char = script[i] ?? ''
    if (quote) {
      if (char === quote) quote = ''
      else word += char
    } else if (char === '"' || char === "'") {
      quote = char
      word ??= ''
    } else if (/\s/.test(char) && char !== '\n') endWord()
    else if (/[;&|\n()]/.test(char)) {
      endCommand()
      if (char === '(' || char === ')') found.push(char)
      if ((char === '&' || char === '|') && script[i + 1] === char) {
        i++
        skip = char === '|'
      }
    } else word = (word ?? '') + char
  }
  endCommand()
  return found
}

/** Folders deep enough for any project; a walk up ends at the disk's root anyway. */
const MAX_UP = 40

/**
 * The folders a package used in `dir` is looked for in, nearest first: its own node_modules and
 * those above it, as Node.js and `npm run` look.
 */
export function modulesFolders(dir: string): string[] {
  const folders: string[] = []
  for (let at = dir; folders.length < MAX_UP; at = dirname(at)) {
    folders.push(join(at, 'node_modules'))
    if (dirname(at) === at) break
  }
  return folders
}
