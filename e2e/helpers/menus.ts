import type { ElectronApplication, Locator, Page } from '@playwright/test'
import { waitFor } from './env'

/** State the main-process stub below keeps on `globalThis`. */
interface ChatMenuStore {
  /** Label of the chat menu item to choose next */
  guiChatMenuChoice?: string | null
  guiChatMenuStubbed?: boolean
  /** The items the chat's More menu offered last time */
  guiChatMenuItems?: string[]
}

/**
 * Chooses `label` from the chat header's More menu, as the user would: a native menu no test
 * can click, so main's next menu offering `label` clicks it instead of showing. Returns what
 * the menu offered.
 */
export function chooseFromChatMenu(app: ElectronApplication, chat: Page, label: string) {
  // dispatchEvent: the chat view can be hidden or offscreen; only its page matters here.
  return chooseFromMenu(app, label, 'the chat menu', () =>
    chat.getByRole('button', { name: 'More', exact: true }).dispatchEvent('click'),
  )
}

/**
 * Chooses `label` from the native menu a toolbar `button` opens (the viewport, the "…"), as
 * the user would. Returns what the menu offered.
 */
export function chooseFromButtonMenu(app: ElectronApplication, button: Locator, label: string) {
  return chooseFromMenu(app, label, 'the menu', () => button.click())
}

/** Chooses `label` from a ruler guide's menu, which `open` (a right-click on it) shows. */
export function chooseFromGuideMenu(
  app: ElectronApplication,
  label: string,
  open: () => Promise<void>,
) {
  return process.platform === 'linux'
    ? chooseFromLinuxMenu(app, label, open)
    : chooseFromMenu(app, label, "the guide's menu", open)
}

/** Clicks `label` in the menu Gui draws itself on Linux (main/popup-menu.ts), once `open` shows it. */
async function chooseFromLinuxMenu(
  app: ElectronApplication,
  label: string,
  open: () => Promise<void>,
): Promise<string[]> {
  await open()
  return waitFor(
    () =>
      app.evaluate(async ({ webContents }, wanted) => {
        for (const wc of webContents.getAllWebContents()) {
          if (!wc.getURL().startsWith('data:text/html')) continue
          const offered = await wc.executeJavaScript(`(() => {
            const rows = [...document.querySelectorAll('[data-gui-popup-menu] button')];
            const name = (row) => row.querySelector('.label')?.textContent ?? '';
            const row = rows.find((each) => name(each) === ${JSON.stringify(wanted)});
            row?.click();
            return row ? rows.map(name) : null;
          })()`)
          if (offered) return offered as string[]
        }
        return null
      }, label),
    `the menu to offer ${label}`,
  )
}

async function chooseFromMenu(
  app: ElectronApplication,
  label: string,
  name: string,
  open: () => Promise<void>,
): Promise<string[]> {
  await app.evaluate(({ Menu }, choice) => {
    const store = globalThis as unknown as ChatMenuStore
    store.guiChatMenuChoice = choice
    if (store.guiChatMenuStubbed) return
    store.guiChatMenuStubbed = true
    const build = Menu.buildFromTemplate.bind(Menu)
    Menu.buildFromTemplate = (template) => {
      const menu = build(template)
      const wanted = store.guiChatMenuChoice
      if (!wanted || !menu.items.some((item) => item.label === wanted)) return menu
      menu.popup = (options) => {
        store.guiChatMenuChoice = null
        store.guiChatMenuItems = menu.items
          .filter((item) => item.type !== 'separator')
          .map((item) => item.label)
        menu.items.find((item) => item.label === wanted && item.enabled)?.click()
        options?.callback?.()
      }
      return menu
    }
  }, label)
  await open()
  // Answered once main has built and "shown" it.
  return waitFor(
    () =>
      app.evaluate(() => {
        const store = globalThis as unknown as ChatMenuStore
        return store.guiChatMenuChoice === null ? (store.guiChatMenuItems ?? []) : null
      }),
    `${name} to offer ${label}`,
  )
}
