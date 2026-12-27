import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const templates = join(import.meta.dirname, '../node_modules/app-builder-lib/templates/nsis')

// updateBySwapping in build/installer.nsh takes the place of some of electron-builder's own steps
// and jumps back in between the others. If this fails, electron-builder has changed its installer:
// compare installSection.nsh and what it includes with updateBySwapping, run the Windows workflow,
// and only then put the new value here.
test("electron-builder's installer is the one that build/installer.nsh was written for", () => {
  const hash = createHash('sha256')
  const names = readdirSync(templates, { recursive: true, encoding: 'utf8' })
    .map((name) => name.replaceAll('\\', '/'))
    .filter((name) => /\.ns[hi]$/.test(name))
    .sort()
  for (const name of names) {
    hash.update(`${name}\n`)
    hash.update(readFileSync(join(templates, name), 'utf8').replaceAll('\r\n', '\n'))
  }
  expect(hash.digest('hex')).toBe(
    'ae87174bc956309bc5d236a11157a0e1b693c3e9d3579d347682374ee401b3e6',
  )
})

// What the Windows workflow can't see, as nobody looks at the window there and the crash was rare.
const script = readFileSync(join(import.meta.dirname, '../build/installer.nsh'), 'utf8')

test("an update's progress comes in front of the other windows, without taking the keyboard", () => {
  const look = /!macro customCheckAppRunning([\s\S]*?)!macroend/.exec(script)?.[1] ?? ''
  // 0x13: no move, no resize, no focus. On top of all (-1), then no longer kept there (-2).
  expect(
    [...look.matchAll(/SetWindowPos\(p \$HWNDPARENT, p (-\d), .*i 0x13\)/g)].map((m) => m[1]),
  ).toEqual(['-1', '-2'])
})

test('the installer takes its files away itself, before Windows unloads what draws its window', () => {
  const end = /Function \.onGUIEnd([\s\S]*?)FunctionEnd/.exec(script)?.[1]
  expect(end).toContain('RMDir /r "$PLUGINSDIR\\7z-out"')
})
