// Undo points of a project in a cloud folder (OneDrive, iCloud) whose sync program is closed or
// offline: its files open, but neither Gui nor git can read them. A process of its own, because
// files that do that need a stand-in for reading them.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fsSync from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ELECTRON_EXPORTS } from '../electron-stand-in'
import { remove } from './remove'

const real = { ...fs }
const base = fsSync.realpathSync(fsSync.mkdtempSync(join(tmpdir(), 'gui-undelivered-')))
const root = join(base, 'project')
/** Names of the files that Gui can't read, with the code it gets */
const refused = new Map<string, string>()

mock.module('electron', () => ELECTRON_EXPORTS)
mock.module('node:fs/promises', () => ({
  ...real,
  open: (async (...args: Parameters<typeof fs.open>) => {
    const file = await real.open(...args)
    const code = refused.get(String(args[0]).split(/[/\\]/).at(-1) ?? '')
    if (code) file.read = () => Promise.reject(Object.assign(new Error(code), { code }))
    return file
  }) as typeof fs.open,
}))
const { Checkpoints } = await import('../../src/main/checkpoints')

/** Git can't read a file when the filter that it reads it through fails. */
const keepFromGit = (names: string[]) =>
  fsSync.writeFileSync(
    join(root, '.gitattributes'),
    names.map((name) => `${name} filter=cloud\n`).join(''),
  )
/** `names` are online only: for Gui, for git, or for both. */
function undelivered(names: string[], who: 'both' | 'gui' | 'git' = 'both') {
  refused.clear()
  if (who !== 'git') for (const name of names) refused.set(name, 'UNKNOWN')
  keepFromGit(who === 'gui' ? [] : names)
}

const files = Array.from({ length: 40 }, (_, i) => `f${String(i).padStart(2, '0')}.txt`)
const put = (path: string, text: string) => {
  fsSync.mkdirSync(dirname(join(root, path)), { recursive: true })
  fsSync.writeFileSync(join(root, path), text)
}
for (const [i, name] of files.entries()) put(`d${i % 7}/${name}`, `${name}\n`)
const env = {
  ...process.env,
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'filter.cloud.clean',
  GIT_CONFIG_VALUE_0: 'false',
  GIT_CONFIG_KEY_1: 'filter.cloud.required',
  GIT_CONFIG_VALUE_1: 'true',
}

let stores = 0
/** What a first undo point holds of `files`, what it says it doesn't, and how many gits it took. */
async function record() {
  const store = join(base, `store-${++stores}`)
  const points = new Checkpoints(root, store, env)
  let gits = 0
  const target = points as unknown as { git: (...args: unknown[]) => Promise<string> }
  const git = target.git.bind(points)
  target.git = (...args) => {
    gits++
    return git(...args)
  }
  const sha = await points.snapshot('x')
  const shadow = `--git-dir=${join(store, fsSync.readdirSync(store)[0])}`
  const ask = (...args: string[]) => execFileSync('git', [shadow, ...args], { encoding: 'utf8' })
  const names = (paths: string[]) => paths.map((path) => path.slice(3)).sort()
  const said = JSON.parse(
    /gui-left-out: (.*)/.exec(ask('log', '-1', '--format=%B', sha))?.[1] ?? '',
  )
  return {
    held: names(
      ask('ls-tree', '-r', '--name-only', sha)
        .split('\n')
        .filter((p) => p.endsWith('.txt')),
    ),
    said: names(said.paths),
    gits,
  }
}

try {
  undelivered([])
  const plain = await record()
  assert.deepEqual([plain.held, plain.said], [files, []])

  for (const online of [files, files.slice(0, 30), files.filter((_, i) => i % 2)]) {
    undelivered(online)
    const got = await record()
    assert.deepEqual(got.said, online)
    assert.deepEqual(
      got.held,
      files.filter((name) => !online.includes(name)),
    )
    // Two for each file when git is asked for every one.
    assert.ok(got.gits < plain.gits + 10, `${got.gits} gits, ${plain.gits} without such files`)
  }

  // Something keeps only Gui from two, as Windows' "Automatic file downloads" can: the one that git
  // can't read either is left out, whichever is looked at first, and nothing else.
  for (const name of ['f30.txt', 'f31.txt']) {
    undelivered(['f30.txt', 'f31.txt'], 'gui')
    keepFromGit([name])
    const own = await record()
    assert.deepEqual([own.held.length, own.said], [39, [name]])
  }

  // A program has locked a part of one file, which git may read around.
  for (const name of ['f17.txt', 'f24.txt']) {
    const others = files.filter((each) => each !== name)
    undelivered(others)
    refused.set(name, 'EBUSY')
    const locked = await record()
    assert.deepEqual([locked.held, locked.said], [[name], others])
  }

  // Gui can read it and git can't: git's answer counts, as ever.
  undelivered(['f07.txt', 'f33.txt'], 'git')
  const filtered = await record()
  assert.deepEqual([filtered.held.length, filtered.said], [38, ['f07.txt', 'f33.txt']])
  console.log('Undo points with undelivered files passed.')
} finally {
  await remove(base)
}
