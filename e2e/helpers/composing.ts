import type { Page } from '@playwright/test'

/**
 * Presses `key` in the field with the keyboard while a word is being composed there, as with a
 * Chinese, Japanese or Korean input method: it's the input method's key (229), and it cancels the
 * word. A Mac tells the page of the key first. `before` looks at the page with the word still there.
 */
export async function pressWhileComposing(
  page: Page,
  key: 'Escape' | 'ArrowDown',
  { word: composed = 'に', before = async () => {} } = {},
) {
  const cdp = await page.context().newCDPSession(page)
  try {
    const word = (text: string) =>
      cdp.send('Input.imeSetComposition', {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      })
    await word(composed)
    const press = { key, code: key, windowsVirtualKeyCode: 229 }
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...press })
    await before()
    await word('')
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...press })
  } finally {
    await cdp.detach()
  }
}
