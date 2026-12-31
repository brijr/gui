import type { WebContents } from 'electron'
import { within } from './web-session'

/*
 * Scripts Gui runs in a page the user is looking at. `webContents.executeJavaScript` and
 * `executeJavaScriptInIsolatedWorld` first wait until the page has stopped loading, so one
 * image, font or script that never answers holds them up for good. These don't wait for it.
 */

/** How long a page gets to answer: one stuck in a script, or behind a dialog, never does. */
export const PAGE_ANSWER_MS = 2000

/** The inspector's protocol commands (Inspector.command), or a debugger's own. */
interface Commands {
  command(method: string, params?: Record<string, unknown>): Promise<unknown>
}

/**
 * What `expression` gives in Gui's own world in the page's main frame, loading or not: it
 * shares the DOM, but the page's scripts can't patch what Gui's run on. Throws when it does.
 * `worldName` keeps its globals apart; asked for again, the same world answers. A promise is
 * waited for.
 */
export async function inGuiWorld(
  inspector: Commands,
  expression: string,
  worldName = 'gui-tools',
): Promise<unknown> {
  const { frameTree } = (await inspector.command('Page.getFrameTree')) as {
    frameTree: { frame: { id: string } }
  }
  const { executionContextId } = (await inspector.command('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id,
    worldName,
  })) as { executionContextId: number }
  const { result, exceptionDetails } = (await inspector.command('Runtime.evaluate', {
    expression,
    contextId: executionContextId,
    awaitPromise: true,
    returnByValue: true,
  })) as {
    result: { value?: unknown }
    exceptionDetails?: { text: string; exception?: { description?: string } }
  }
  if (exceptionDetails)
    throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
  return result.value
}

/**
 * What `expression` gives in the page's own world, loading or not; null when it fails, the
 * page goes away, or it doesn't answer within PAGE_ANSWER_MS.
 */
export function inPage(wc: WebContents, expression: string): Promise<unknown> {
  // Async, as a frame that's gone throws at once rather than rejecting.
  // guard-ok bounded-page-calls: `within` is around it, below
  const asked = async () => (await wc.mainFrame.executeJavaScript(expression)) as unknown
  return within(asked(), PAGE_ANSWER_MS)
}

/** Runs in an isolated world, so a previewed page can't fake where focus is. */
const EDITING_TEXT = `(() => {
  const el = document.activeElement
  if (!el) return false
  // The chat box keeps focus after sending; empty, it has no typing to undo.
  if (el.hasAttribute('data-undo-passthrough') && (el.value ?? el.textContent) === '') return false
  if (el.isContentEditable || el.tagName === 'TEXTAREA') return true
  return el.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'].includes(el.type)
})()`

/**
 * Whether the keyboard is in a text field of the page. A page that can't say in time counts as
 * one: undoing typing there does no harm, undoing the agent's last change instead would.
 */
export async function isEditingText(wc: WebContents): Promise<boolean> {
  const { debugger: tools } = wc
  const loading = wc.isLoadingMainFrame() && tools.isAttached()
  const asked = loading
    ? inGuiWorld(
        { command: (method, params) => tools.sendCommand(method, params) },
        EDITING_TEXT,
      ).catch(() => true)
    : wc.executeJavaScriptInIsolatedWorld(1001, [{ code: EDITING_TEXT }]).catch(() => false)
  const editing = await within(asked, PAGE_ANSWER_MS)
  return editing === null || editing === true
}
