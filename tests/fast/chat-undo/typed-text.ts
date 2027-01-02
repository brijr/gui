import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { rewriteText } from '../../../src/main/text-edit'
import { check, dialogs, open, userData } from './setup'

// Text typed over in the page that went into the wrong line, as it could when a save had just
// moved the lines: Undo is by the file's versions, whatever line it was.

const PAGE = `\uFEFFexport default () => (\r
  <main>\r
    <p>Open</p>\r
    <p>Open</p>\r
  </main>\r
)\r
`
/** The file once `after` is in the paragraph on `line`. */
const typed = (line: number, after: string, text = PAGE) => {
  const lines = text.split('\n')
  lines[line - 1] = lines[line - 1].replace('Open', after)
  return lines.join('\n')
}

await check('Text that landed in a neighbour’s line', async () => {
  const tab = await open('typed', { 'page.jsx': PAGE, 'card.jsx': PAGE })
  const type = async (file: string, line: number, after: string) => {
    const path = join(userData, 'typed', file)
    const write = () => rewriteText(path, 'Open', after, { line, column: 5, tag: 'p' })
    assert.equal(await tab.chat.writeTextEdit({ before: 'Open', after }, path, write), true)
    assert.equal(readFileSync(path, 'utf8'), typed(line, after))
    return tab.chat.snapshot().turns.at(-1)?.id ?? ''
  }
  const first = await type('page.jsx', 4, 'Closed')
  const second = await type('card.jsx', 3, 'Open all day and night')
  // Into another file: that one alone goes back.
  await tab.chat.restoreTurn(second)
  tab.has({ 'page.jsx': typed(4, 'Closed'), 'card.jsx': PAGE })
  await tab.chat.restoreTurn(first)
  tab.has({ 'page.jsx': PAGE, 'card.jsx': PAGE })
  await tab.chat.redo()
  tab.has({ 'page.jsx': typed(4, 'Closed') })

  // What the user has saved there since isn't thrown away without a question.
  const mine = typed(3, 'Mine', typed(4, 'Closed'))
  tab.put({ 'page.jsx': mine })
  await tab.chat.restoreTurn(first).catch(() => undefined)
  assert.deepEqual(dialogs.asked.splice(0), [['page.jsx']])
  tab.has({ 'page.jsx': mine })
  await tab.close()
})
