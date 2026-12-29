import { afterAll, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { readKept, readKeptSync } from '../src/main/atomic-file'

const root = mkdtempSync(join(tmpdir(), 'gui-kept-files-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

// The user's settings, recent projects, trust, start commands, canvases and agents.
test.each(['moment', 'stays'])(
  'files another program holds (%s) are never taken for empty, or written over',
  async (mode) => {
    const result = await promisify(execFile)(process.execPath, [
      join(import.meta.dirname, 'fast', 'busy-files.ts'),
      mode,
    ])
    expect(result.stdout).toContain(`Files held by another program passed (${mode}).`)
    expect(result.stderr).toBe('')
  },
  20_000,
)

test('a file that isn’t there is no error, and holds nothing up', async () => {
  const none = join(root, 'none.json')
  expect(await readKept(none)).toBeNull()
  expect(readKeptSync(none)).toBeNull()
  writeFileSync(none, '')
  expect(await readKept(none)).toBe('')
  expect(readKeptSync(none)).toBe('')
  // A path under what turns out to be a file: a dropped file is asked whether it's a canvas.
  expect(await readKept(join(none, 'canvas.json'))).toBeNull()
  expect(readKeptSync(join(none, 'canvas.json'))).toBeNull()
})

// Root reads whatever it likes.
test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'one Gui may not read is neither missing nor empty',
  async () => {
    const file = join(root, 'locked.json')
    writeFileSync(file, '{"good":true}')
    chmodSync(file, 0)
    await expect(readKept(file)).rejects.toThrow('Gui can’t read locked.json right now.')
    expect(() => readKeptSync(file)).toThrow('Gui can’t read locked.json right now.')
    setTimeout(() => chmodSync(file, 0o600), 15)
    expect(await readKept(file)).toBe('{"good":true}')
  },
)

// `ulimit -f` makes any system take part of a write without an error, as Linux does on a nearly
// full disk. Windows has no such limit.
test.skipIf(process.platform === 'win32')(
  'a save at quit that the disk takes only part of leaves the file that was there',
  async () => {
    const dir = join(root, 'cut')
    mkdirSync(dir)
    const file = join(dir, 'chat.json')
    const good = JSON.stringify({ turns: 'x'.repeat(100_000) })
    writeFileSync(file, good)
    const save = `
      const { writeFileAtomicSync } = await import(${JSON.stringify(join(import.meta.dirname, '../src/main/atomic-file.ts'))})
      try { writeFileAtomicSync(${JSON.stringify(file)}, JSON.stringify({ turns: 'y'.repeat(3e6) })); console.log('saved') }
      catch (error) { console.log(error.code) }`
    const { stdout } = await promisify(execFile)('/bin/sh', [
      '-c',
      // Files of at most 1 or 2 MB, as the shell counts.
      `trap '' XFSZ; ulimit -f 2048; exec "$0" -e "$1"`,
      process.execPath,
      save,
    ])
    expect(stdout.trim()).toBe('EFBIG')
    expect(readFileSync(file, 'utf8')).toBe(good)
    expect(readdirSync(dir)).toEqual(['chat.json'])
  },
  20_000,
)
