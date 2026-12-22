import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from './helpers/test'

/** Builds a tiny valid 0.1s 8 kHz mono PCM WAV buffer so Chromium decodes audio metadata cleanly. */
function silentWav(): Buffer {
  const sampleRate = 8000
  const samples = 800
  const dataSize = samples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  return buf
}

test('composer + menu, file & audio path attachments, and @ mention menu', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const { chat, fixture } = session

  const box = chat
    .getByRole('textbox', { name: /^Message / })
    .or(chat.getByRole('combobox', { name: /^Message / }))
  const addButton = chat.getByRole('button', { name: 'Add to message' })

  // + button opens the unified insert menu with all four entries.
  await addButton.click()
  const menu = chat.getByRole('menu', { name: 'Add to message' })
  await expect(menu.getByRole('menuitem', { name: 'Attach files…' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Attach folder…' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: /Commands/ })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: /Mention attachment/ })).toBeVisible()

  // Choosing Mention attachment with nothing attached shows the quiet hint, which hides on typing.
  await menu.getByRole('menuitem', { name: /Mention attachment/ }).click()
  await expect(chat.getByText('Attach files or images to mention them')).toBeVisible()
  await box.type('media')
  await expect(chat.getByText('Attach files or images to mention them')).toBeHidden()

  // Clear draft and attach a real PDF + WAV audio file through the unified file picker.
  await box.fill('')
  const pdfPath = join(fixture.base, 'spec.pdf')
  const wavPath = join(fixture.base, 'note.wav')
  writeFileSync(pdfPath, '%PDF-1.4\n%test\n')
  writeFileSync(wavPath, silentWav())

  await chat.locator('input[type="file"]').setInputFiles([pdfPath, wavPath])

  const strip = chat.getByRole('list', { name: 'Attached files and folders' })
  await expect(strip.getByText('spec.pdf')).toBeVisible()
  await expect(strip.getByRole('button', { name: 'Play note.wav' })).toBeVisible()
  await expect(box.locator('[data-piece="path"]')).toHaveCount(2)

  // Deleting inline text keeps attachments in the strip; typing @ lists them for re-insertion.
  await box.click()
  await box.press('ControlOrMeta+a')
  await box.press('Backspace')
  await expect(box.locator('[data-piece="path"]')).toHaveCount(0)
  await expect(strip.getByText('spec.pdf')).toBeVisible()

  await box.type('Review @sp')
  const mentions = chat.getByRole('listbox', { name: 'Attached items' })
  await expect(mentions.getByRole('option', { name: /spec\.pdf/ })).toBeVisible()
  await mentions.getByRole('option', { name: /spec\.pdf/ }).click()
  await expect(box.locator('[data-piece="path"]')).toHaveCount(1)

  // Removing an attachment removes its card from the strip.
  await strip.getByRole('button', { name: 'Remove note.wav' }).click()
  await expect(strip.getByRole('button', { name: 'Play note.wav' })).toHaveCount(0)
  await expect(strip.getByText('spec.pdf')).toBeVisible()

  // Sending renders the file inline as a chip in the user message bubble (not a raw path).
  await box.press('Enter')
  const sentChip = chat.locator('[data-user-message] [data-file-ref="1"]')
  await expect(sentChip).toBeVisible()
  await expect(sentChip).toHaveText('spec.pdf')
  await expect(sentChip).toHaveAttribute('title', pdfPath)
  await chat.evaluate(() => window.gui.cancel())
})
