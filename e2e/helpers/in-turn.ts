import type { ElectronApplication } from '@playwright/test'

/**
 * Runs all that `app.evaluate` runs in Gui's main process in a turn of its own. Playwright asks
 * through the debugger, which answers in the middle of whatever Gui's code is doing just then. A
 * menu item clicked there changed a layout halfway through it, Gui threw, and Electron's box about
 * the error held the whole app until the test's time was up (1 in about 9,000 clicks). A timer
 * stopped there, just as Node was about to call it, ends the same way: "timer._onTimeout is not a
 * function". What a person does always waits for its turn, so nothing of that could happen to them.
 */
export function evaluateInTurn(app: ElectronApplication): void {
  const evaluate = app.evaluate.bind(app)
  const inTurn = (ask: unknown, arg?: unknown) =>
    evaluate(
      (electron, { source, arg }) =>
        new Promise((resolve, reject) => {
          setImmediate(() => {
            try {
              // As Playwright itself turns the text of a function back into one.
              // biome-ignore lint/security/noGlobalEval: the test's own function
              const run = globalThis.eval(`(${source})`)
              resolve(run(electron, arg))
            } catch (error) {
              reject(error)
            }
          })
        }),
      { source: String(ask), arg },
    )
  app.evaluate = inTurn as typeof app.evaluate
}
