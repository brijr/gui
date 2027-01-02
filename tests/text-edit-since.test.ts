import { afterAll, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectTab as Tab } from '../src/main/tab'
import { ELECTRON_EXPORTS } from './electron-stand-in'

mock.module('electron', () => ELECTRON_EXPORTS)
const { ProjectTab } = await import('../src/main/tab')

const root = realpathSync(mkdtempSync(join(tmpdir(), 'gui-text-edit-since-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const file = join(root, 'page.tsx')
const SOURCE = '<p>Open</p>\n'

/** Types over a text double-clicked `later` ms after its file was saved: whose change it is. */
async function typeOver(later: number) {
  writeFileSync(file, SOURCE)
  const now = spyOn(Date, 'now').mockReturnValue(statSync(file).ctimeMs + later)
  const sent: unknown[] = []
  const at = { x: 1, y: 1 }
  let done: Promise<void> | undefined
  const tab: Tab = Object.assign(Object.create(ProjectTab.prototype), {
    textEdit: null,
    textEditAsked: { at, until: Date.now() + 1, click: null },
    state: { remote: null, project: { root }, preview: { selectable: true } },
    picker: { picking: true },
    inspector: { nodeAt: async () => 7 },
    preview: { webContents: { focus() {} } },
    panel: { untuck: () => false },
    resources: {
      board: null,
      chat: {
        writeTextEdit: (_edit: unknown, _file: string, write: () => Promise<boolean>) => write(),
        sendTextEdit: (edit: unknown) => sent.push(edit),
      },
    },
    setSelecting: async () => {},
    queuePick: (run: () => Promise<void>) => {
      done = run()
    },
    inspectElement: async () => ({
      tag: 'p',
      styles: {},
      source: { file: 'page.tsx', line: 1, column: 1, approximate: false, atTag: true },
    }),
  })
  const id = tab.startTextEdit(at, 'Open', false)
  // However long it's typed for, a save meanwhile counts.
  now.mockReturnValue(statSync(file).ctimeMs + 60_000)
  tab.endTextEdit(id ?? '', 'Closed')
  await done
  now.mockRestore()
  expect(readFileSync(file, 'utf8')).toBe(sent.length ? SOURCE : '<p>Closed</p>\n')
  return sent.length ? 'the agent' : 'Gui'
}

// React keeps the elements on the page: after a save, the one that was double-clicked can be
// its neighbour, with the same text.
test('a file saved since the double-click, or right before it, is the agent’s to change', async () => {
  expect(await typeOver(5_000)).toBe('Gui')
  expect(await typeOver(-5_000)).toBe('the agent')
  expect(await typeOver(100)).toBe('the agent')
})
