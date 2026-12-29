import { afterAll, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const root = mkdtempSync(join(tmpdir(), 'gui-kept-files-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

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
