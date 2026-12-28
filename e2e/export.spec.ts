import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { waitFor } from './helpers/env'
import type { GuiSession, LaunchOptions } from './helpers/session'
import { expect, test } from './helpers/test'
import { ask, installToolAgent } from './helpers/tool-agent'

// A frame's Export submenu: the native menu and save dialog are stood in for.

/**
 * Chooses Export > `label` from the frame's menu; the save dialog answers `file` and records its
 * default name. With `quit`, Gui is quit as the export starts.
 */
async function chooseExport(
  session: GuiSession,
  id: string,
  { label, file, quit = false }: { label: string; file: string; quit?: boolean },
) {
  await session.app.evaluate(
    ({ app, Menu, dialog }, { label, file, quit }) => {
      const store = globalThis as unknown as { guiSaved?: string[] }
      store.guiSaved = []
      dialog.showSaveDialog = (async (...args: unknown[]) => {
        store.guiSaved?.push((args.at(-1) as { defaultPath: string }).defaultPath)
        if (quit) setImmediate(() => app.quit())
        return { canceled: false, filePath: file }
      }) as unknown as typeof dialog.showSaveDialog
      const build = Menu.buildFromTemplate.bind(Menu)
      Menu.buildFromTemplate = (template) => {
        const menu = build(template)
        const exporting = menu.items.find((item) => item.label === 'Export')
        if (exporting) {
          menu.popup = () => exporting.submenu?.items.find((item) => item.label === label)?.click()
          Menu.buildFromTemplate = build
        }
        return menu
      }
    },
    { label, file, quit },
  )
  await session.chrome.evaluate((id) => window.gui.showFrameMenu(id), id)
}

/** Exports it, and says the name the save dialog offered. */
async function exportAs(session: GuiSession, id: string, label: string, file: string) {
  await chooseExport(session, id, { label, file })
  return waitFor(
    () => session.app.evaluate(() => (globalThis as unknown as { guiSaved: string[] }).guiSaved[0]),
    `the save dialog for ${label}`,
  )
}

async function openWithFrame(launch: (options: LaunchOptions) => Promise<GuiSession>) {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  await session.chrome.getByRole('button', { name: /New canvas/ }).click()
  await installToolAgent(session)
  await ask(session, [
    {
      name: 'canvas_create_frame',
      args: { name: 'One', width: 1440, height: 900, html: '<!doctype html><h1>One</h1>' },
    },
  ])
  return session
}

test('a frame exports as one-page PDF and as a PNG named for its scale', async ({ launch }) => {
  test.skip(
    process.platform === 'linux',
    'Linux draws its own menus, not the one stood in for here',
  )
  const session = await openWithFrame(launch)
  const pdf = join(tmpdir(), `gui-export-${Date.now()}.pdf`)
  expect(await exportAs(session, 'one', 'PDF', pdf)).toBe('one.pdf')
  const bytes = await waitFor(() => {
    try {
      return readFileSync(pdf, 'latin1')
    } catch {
      return null
    }
  }, 'the PDF written')
  expect(bytes.startsWith('%PDF')).toBe(true)
  expect(bytes.match(/\/Type \/Page\b(?!s)/g)).toHaveLength(1)

  const png = join(tmpdir(), `gui-export-${Date.now()}.png`)
  expect(await exportAs(session, 'one', 'PNG 1×', png)).toBe('one@1x.png')
})

test('Gui quits while a frame is being exported', async ({ launch }) => {
  test.skip(
    process.platform === 'linux',
    'Linux draws its own menus, not the one stood in for here',
  )
  const session = await openWithFrame(launch)
  const png = join(tmpdir(), `gui-export-${Date.now()}.png`)
  await chooseExport(session, 'one', { label: 'PNG 1×', file: png, quit: true })
  // Closing the session is the check (closeApp): no box about the export holds Gui open.
})
