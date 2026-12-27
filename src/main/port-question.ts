import type { IPty } from 'node-pty'

const ESC = '\u001b'
/** What a terminal draws around the words: colors, the cursor's moves, line breaks, a frame. */
const DRAWN = new RegExp(
  `${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^\u0007${ESC}]*(?:\u0007|${ESC}\\\\)|[\\s│|]+`,
  'g',
)
/**
 * The questions, as each tool words them, once `DRAWN` is gone: a narrow terminal breaks a line
 * anywhere. Between the two halves of the first come the program on that port and its folder.
 */
const QUESTIONS = [
  // Create React App and what's built on it, Docusaurus, Gatsby ("at")
  'Somethingisalreadyrunning(?:on|at)port\\d+.{0,1500}?Wouldyouliketoruntheapp(?:on|at)anotherportinstead\\?',
  // Angular
  'Port\\d+isalreadyinuse\\.Wouldyouliketouseadifferentport\\?',
  // Storybook
  'Port\\d+isnotavailable\\.WouldyouliketorunStorybookonport\\d+instead\\?',
]
/** What stands behind a question that waits, and says that Return means yes */
const RETURN_IS_YES = '[›»]?\\(Y/n\\)|[●>]Yes/○?No[└—]?'
const ASKED = new RegExp(`(?:${QUESTIONS.join('|')})(?:${RETURN_IS_YES})$`)
/** Enough of the output for a question that names a program by its whole command line */
const KEPT = 8000
/** The question is looked for only where the output ends in an answer to give. */
const ENDS = 300
/** A question that waits has nothing printed after it for this long. */
const QUIET_MS = 150

/** Whether a dev server's output ends in a question whether to take another port, yes unless told no. */
export const asksForOtherPort = (output: string) =>
  /Y\/n|Yes/.test(output.slice(-ENDS)) && ASKED.test(output.slice(-KEPT).replace(DRAWN, ''))

/**
 * Presses Return for a dev server that asks whether to take another port, as its own is taken:
 * nobody can type in its log, and it would wait for good. Once, and only while `starting`.
 */
export function answerPortQuestion(proc: Pick<IPty, 'onData' | 'write'>, starting: () => boolean) {
  let output = ''
  let timer: NodeJS.Timeout | undefined
  const reading = proc.onData((chunk) => {
    clearTimeout(timer)
    if (!starting()) return reading.dispose()
    output = (output + chunk).slice(-KEPT)
    if (!asksForOtherPort(output)) return
    timer = setTimeout(() => {
      reading.dispose()
      if (starting()) proc.write('\r')
    }, QUIET_MS)
    timer.unref()
  })
}
