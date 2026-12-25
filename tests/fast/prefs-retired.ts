// Isolated process: the Electron stub must not replace modules used by other fast tests, and
// prefs.json has to be on disk before the module first reads it.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const userData = await mkdtemp(join(tmpdir(), 'gui-prefs-retired-'))
mock.module('electron', () => ({ app: { getPath: () => userData } }))

const file = join(userData, 'prefs.json')
// A file from a version that had the variations bar, and its corner, over the preview.
writeFileSync(
  file,
  JSON.stringify({
    chatCorner: { x: 'left', y: 'top' },
    rulers: true,
    variationsCorner: { x: 'right', y: 'bottom' },
  }),
)

const { flushPrefsSync, getPrefs, setPrefs } = await import('../../src/main/prefs')

try {
  // It loads: what's still a setting keeps its value, and the retired one is gone.
  const prefs = getPrefs()
  assert.deepEqual(prefs.chatCorner, { x: 'left', y: 'top' })
  assert.equal(prefs.rulers, true)
  assert.equal('variationsCorner' in prefs, false)

  // The next save leaves it out of the file.
  setPrefs({ crashReports: false })
  flushPrefsSync()
  const onDisk = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(onDisk.crashReports, false)
  assert.deepEqual(onDisk.chatCorner, { x: 'left', y: 'top' })
  assert.equal('variationsCorner' in onDisk, false)
  console.log('Preferences from an older version passed.')
} finally {
  await rm(userData, { recursive: true, force: true })
}
