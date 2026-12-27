import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { answerPortQuestion, asksForOtherPort } from '../src/main/port-question'
import * as processes from '../src/main/process'
import * as shellEnv from '../src/main/shell-env'

// Dev servers that ask whether to take another port. What each prints is as it came from the real
// tool in a terminal, but for the paths.

const PRESSED = '\r'
/** The `prompts` package, which most of them use */
const prompts = (words: string) =>
  `\u001b[2K\u001b[1G\u001b[36m?\u001b[39m \u001b[1m${words}\u001b[22m \u001b[90m›\u001b[39m \u001b[90m(Y/n)\u001b[39m`
const TAKEN_BY =
  '\u001b[33mSomething is already running on port 3000. Probably:\u001b[39m\r\n\u001b[33m  \u001b[36mnode /shop/server.js --what?\u001b[39m\u001b[33m\u001b[90m (pid 44690)\u001b[39m\u001b[33m\u001b[39m\r\n\u001b[33m\u001b[90m\u001b[39m\u001b[33m\u001b[34m  in \u001b[39m\u001b[33m\u001b[36m/shop\u001b[39m\u001b[33m\u001b[39m\r\n\r\nWould you like to run the app on another port instead?'

const REACT = prompts(TAKEN_BY)
const ANGULAR =
  ' \u001b[1mPort 4200 is already in use.\r\nWould you like to use a different port?\u001b[22m \u001b[2m(Y/n)\u001b[22m\u001b[47G'
const STORYBOOK =
  '\u001b[?25l\u001b[90m│\u001b[39m\r\n\u001b[36m◆\u001b[39m  Port 6006 is not available.\r\n\u001b[0m\u001b[36m│\u001b[39m\u001b[0m  \u001b[2mWould you like to run Storybook on port 6007 instead?\u001b[22m\r\n\u001b[36m│\u001b[39m  \u001b[32m●\u001b[39m Yes \u001b[2m/\u001b[22m \u001b[2m○\u001b[22m \u001b[2mNo\u001b[22m\r\n\u001b[36m└\u001b[39m\r\n'

const QUESTIONS: Record<string, string> = {
  'Create React App 5': REACT,
  // inquirer 6: its lines are broken by itself, and it puts the cursor where it is
  'Create React App 3': `\u001b[32m?\u001b[39m \u001b[1m${TAKEN_BY}\u001b[22m\u001b[0m \u001b[0m\u001b[2m(Y/n) \u001b[22m\u001b[61D\u001b[61C`,
  Docusaurus: prompts(
    '\u001b[33m\u001b[1m[WARNING]\u001b[22m\u001b[1m Something is already running on port 3000.\r\n\u001b[33mWould you like to run the app on another port instead?\u001b[39m',
  ),
  Gatsby: `\r\nSomething is already running at port 8000\r\n\u001b[?25l${prompts('Would you like to run the app at another port instead?')}`,
  'Angular 21': ANGULAR,
  'Angular 13':
    '\u001b[32m?\u001b[39m \u001b[1mPort 4200 is already in use.\u001b[22m\r\n\u001b[1mWould you like to use a different port?\u001b[22m\u001b[0m \u001b[0m\u001b[2m(Y/n) \u001b[22m\u001b[46D\u001b[46C',
  'Storybook 10': STORYBOOK,
  'Storybook 10, in a narrow terminal':
    '\u001b[36m◆\u001b[39m  Port 6006 is not available.\r\n\u001b[36m│\u001b[39m  \u001b[2mWould you like to run Storybook on port 6007\u001b[22m\r\n\u001b[36m│\u001b[39m  \u001b[2minstead?\u001b[22m\r\n\u001b[36m│\u001b[39m  \u001b[32m●\u001b[39m Yes \u001b[2m/\u001b[22m \u001b[2m○\u001b[22m \u001b[2mNo\u001b[22m\r\n\u001b[36m└\u001b[39m\r\n',
  'Storybook 8': prompts(
    'Port 6006 is not available. Would you like to run Storybook on port 6007 instead?',
  ),
  'Create React App on Windows': REACT.replace('›', '»'),
  'Storybook in a Windows console without its signs': STORYBOOK.replace('●', '>')
    .replace('○', ' ')
    .replaceAll('│', '|')
    .replace('└', '—'),
}

describe('whether Return takes another port', () => {
  for (const [name, output] of Object.entries(QUESTIONS))
    test(name, () => {
      expect(asksForOtherPort(output)).toBe(true)
      expect(asksForOtherPort(`webpack 5\r\n${'x\r\n'.repeat(9000)}${output}`)).toBe(true)
    })

  test('no other question, whatever Return would do there', () => {
    for (const words of [
      'Port 3000 is already in use. Kill the process?',
      'Something is already running on port 3000. Would you like to kill it?',
      'Something is already running on port 3000.\r\n\r\nDo you want to stop it and run the app instead?',
      'We need to reset the "public" schema. All data will be lost. Are you sure?',
      'Would you like to run the app on another port instead?',
      'Would you like to use a different port?',
      'Would you like to install the missing packages?',
      'Admin permissions are required to run a server on a port below 1024.\r\n\r\nWould you like to run the app on another port instead?',
    ])
      expect(asksForOtherPort(prompts(words)), words).toBe(false)
    expect(
      asksForOtherPort('Need to install the following packages:\r\nx\r\nOk to proceed? (y) '),
    ).toBe(false)
  })

  test('nor one of these where Return says no', () => {
    for (const output of [REACT, ANGULAR])
      expect(asksForOtherPort(output.replace('(Y/n)', '(y/N)'))).toBe(false)
    expect(asksForOtherPort(STORYBOOK.replace('●', '-').replace('○', '●').replace('-', '○'))).toBe(
      false,
    )
  })

  test('nor its words in a log, answered, or with more after them', () => {
    const words = 'Port 4200 is already in use. Would you like to use a different port?'
    for (const output of [
      `${words}\r\n`,
      `[watch] src/ports.ts changed: "${words} (Y/n)"\r\n`,
      `${REACT}\r\nCompiling...`,
      REACT.replace(/›.*/, '… yes\r\n'),
      `${ANGULAR.replace(/\(Y.*/, '')}Yes\r\n`,
      `${prompts(words)}${prompts('Reset the database?')}`,
    ])
      expect(asksForOtherPort(output), output).toBe(false)
  })
})

/** A terminal that `says` things, and keeps what was typed in it. */
function terminal() {
  const readers = new Set<(chunk: string) => void>()
  const typed: string[] = []
  return {
    typed,
    says: (chunk: string) => {
      for (const reader of [...readers]) reader(chunk)
    },
    listeners: () => readers.size,
    // No process of this computer's: whose ports are looked at would be the app's.
    pid: 999_999_999,
    onData: (reader: (chunk: string) => void) => {
      readers.add(reader)
      return { dispose: () => void readers.delete(reader) }
    },
    onExit: () => ({ dispose: () => undefined }),
    write: (text: string | Buffer) => void typed.push(String(text)),
    resize: () => undefined,
  }
}

describe('pressing it', () => {
  beforeEach(() => void jest.useFakeTimers())
  afterEach(() => void jest.useRealTimers())
  const wait = (ms: number) => void jest.advanceTimersByTime(ms)

  test('once the question has stood for a moment, and only once', () => {
    const proc = terminal()
    answerPortQuestion(proc, () => true)
    // It arrives cut anywhere.
    for (let i = 0; i < REACT.length; i += 7) proc.says(REACT.slice(i, i + 7))
    wait(100)
    expect(proc.typed).toEqual([])
    wait(100)
    expect(proc.typed).toEqual([PRESSED])
    proc.says(REACT)
    wait(1000)
    expect(proc.typed).toEqual([PRESSED])
    expect(proc.listeners()).toBe(0)
  })

  test('not when more is printed meanwhile: it wasn’t waiting', () => {
    const proc = terminal()
    answerPortQuestion(proc, () => true)
    proc.says(ANGULAR)
    wait(100)
    proc.says('\r\nerror: port 4200 is taken\r\n')
    wait(1000)
    expect(proc.typed).toEqual([])
  })

  test('not once the app isn’t starting any more', () => {
    const proc = terminal()
    let starting = true
    answerPortQuestion(proc, () => starting)
    proc.says(ANGULAR)
    starting = false
    wait(1000)
    expect(proc.typed).toEqual([])
    const later = terminal()
    answerPortQuestion(later, () => starting)
    later.says(ANGULAR)
    wait(1000)
    expect(later.typed).toEqual([])
    // An app that runs is not read any longer.
    const running = terminal()
    answerPortQuestion(running, () => starting)
    running.says('ready')
    expect(running.listeners()).toBe(0)
  })
})

const realShellEnv = { ...shellEnv }
const realProcess = { ...processes }
let proc: ReturnType<typeof terminal> | null = null
mock.module('../src/main/shell-env', () => ({
  ...realShellEnv,
  getShellEnv: () => (proc ? Promise.resolve({ SHELL: '/bin/sh' }) : realShellEnv.getShellEnv()),
}))
mock.module('../src/main/process', () => ({
  ...realProcess,
  spawnPty: (...args: Parameters<typeof processes.spawnPty>) =>
    proc ?? realProcess.spawnPty(...args),
}))
afterAll(() => {
  proc = null
  mock.module('../src/main/shell-env', () => realShellEnv)
  mock.module('../src/main/process', () => realProcess)
})
const { DevServer } = await import('../src/main/dev-server')

describe('in the dev server’s own log', () => {
  /** What Gui typed after a command it ran asked, and `ms` passed. */
  async function typed(run: (server: InstanceType<typeof DevServer>) => unknown, ms: number) {
    proc = terminal()
    const server = new DevServer('/shop')
    try {
      void run(server)
      for (let i = 0; i < 50 && proc.listeners() === 0; i++)
        await new Promise((r) => setTimeout(r, 2))
      proc.says(ANGULAR)
      const until = Date.now() + ms
      while (Date.now() < until && proc.typed.length === 0)
        await new Promise((r) => setTimeout(r, 10))
      return proc.typed
    } finally {
      ;(server as unknown as { proc: null }).proc = null
      void server.dispose()
    }
  }

  test('an app that Gui starts is answered', async () => {
    expect(await typed((server) => server.start('ng serve'), 4000)).toEqual([PRESSED])
  })

  test('one that has to be at an address set in Gui isn’t, nor is an install', async () => {
    expect(
      await typed((server) => server.start('ng serve', 'http://localhost:4200/'), 400),
    ).toEqual([])
    expect(await typed((server) => server.runTask('npm install', '/shop'), 400)).toEqual([])
  })
})
