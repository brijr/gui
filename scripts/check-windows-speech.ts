// Proves that an installed Windows Gui turns speech into text: Gui's own code downloads the real
// speech model (672 MB) into a temporary folder, Windows' own voice says something into a file
// (nothing is played), and the installed Gui's speech worker writes it down, both as Gui runs it
// (a utility process) and on the installed Gui.exe itself. It says how long that takes, how much
// memory, and how far the words are from where they were said. .github/workflows/windows.yml
// runs it when asked to (`gh workflow run windows.yml --ref <branch> -f speech=true`):
//
//   bun build scripts/check-windows-speech.ts --target=node --format=esm --external electron \
//     --external node-pty --outfile out/windows-speech/main.mjs
//   .\node_modules\electron\dist\electron.exe out/windows-speech/main.mjs <installed Gui.exe>
//
// A person's own Gui is never read or changed. Exits 1 if anything is wrong.
import { appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { cpus, tmpdir, totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { app } from 'electron'
import type { SpeechAnswer } from '../src/main/speech-worker'
import type { TranscriptSegment } from '../src/main/transcribe'

// Bundled into out/windows-speech/.
const root = join(import.meta.dirname, '..', '..')
const installed = process.argv.slice(2).find((arg) => arg.toLowerCase().endsWith('.exe')) ?? ''
const data = mkdtempSync(join(tmpdir(), 'gui-windows-speech-'))
app.setPath('userData', join(data, 'Gui'))
const MEMORY_LIMIT_MB = 3000

/** To stdout, and to a file the workflow prints, should Electron's stdout not reach it. */
function log(line: string) {
  console.log(line)
  appendFileSync(join(root, 'out', 'windows-speech', 'log.txt'), `${line}\n`)
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`

async function main() {
  const { execFile, forkUtility, killUtility, spawnProcess } = await import('../src/main/process')
  const { SPEECH_ENGINE, speechModel } = await import('../src/main/speech-model')
  const { readSpeech } = await import('../src/main/speech-engine')
  const { quietSpans } = await import('../src/main/speech-words')
  assert(existsSync(installed), 'give the installed Gui.exe')
  const cpu = `${cpus().length} × ${cpus()[0]?.model.trim()}`
  log(`${cpu}, ${Math.round(totalmem() / 1e9)} GB; Electron ${process.versions.electron}`)

  // Gui's own download, through the system's network settings and Hugging Face's redirects.
  let started = performance.now()
  assert(speechModel.supported, 'Gui says this computer has no speech engine')
  assert(!(await speechModel.ready()), 'the model is there already')
  let last = 0
  speechModel.on('change', () => {
    const { received, total } = speechModel.state
    if (received - last < total / 5) return
    last = received
    log(`     ${Math.round(received / 1e6)} of ${Math.round(total / 1e6)} MB`)
  })
  await speechModel.download()
  assert(speechModel.state.status === 'ready', `no model: ${speechModel.state.error}`)
  assert(await speechModel.ready(), 'the model isn’t where it should be')
  log(`ok   the model downloaded in ${seconds(performance.now() - started)}`)

  /** Windows' own voice, into a 16 kHz mono file */
  async function say(name: string, ssml: string) {
    const file = join(data, `${name}.wav`)
    const script = `
      $ErrorActionPreference = 'Stop'
      Add-Type -AssemblyName System.Speech
      $voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
      $voice.SelectVoiceByHints('NotSet', 'NotSet', 0, [Globalization.CultureInfo]'en-US')
      $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, 'Sixteen', 'Mono')
      $voice.SetOutputToWaveFile('${file}', $format)
      $voice.SpeakSsml('<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">${ssml}</speak>')
      $voice.Dispose()`
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const options = { timeout: 5 * 60_000, windowsHide: true }
    await new Promise<void>((resolve, reject) =>
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        options,
        (error, _out, stderr) =>
          error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(),
      ),
    )
    return file
  }
  const PAUSE = '<break time="1500ms"/>'
  const LINE = `Make this button bigger. ${PAUSE} Then move that card over here. ${PAUSE} `
  const short = await say('short', LINE)
  const long = await say('long', LINE.repeat(24))
  const lengthOf = async (file: string) => ((await stat(file)).size / 32_000) * 1000

  const resources = join(dirname(installed), 'resources')
  const worker = join(resources, 'app.asar', 'out', 'main', 'speech-worker.js')
  const args = (file: string) => [SPEECH_ENGINE, speechModel.folder, file]

  /** As Gui does it (src/main/speech.ts) */
  async function hear(file: string) {
    let peak = 0
    const child = forkUtility(worker, args(file), 'Gui Speech')
    const watch = setInterval(() => {
      const own = app.getAppMetrics().find(({ pid }) => pid === child.pid)
      const { peakWorkingSetSize = 0, privateBytes = 0 } = own?.memory ?? {}
      peak = Math.max(peak, peakWorkingSetSize / 1000, privateBytes / 1000)
    }, 100)
    const began = performance.now()
    try {
      const answer = await new Promise<SpeechAnswer>((resolve, reject) => {
        child.once('message', resolve)
        child.once('exit', (code) => reject(new Error(`the worker ended (${code})`)))
      })
      assert('segments' in answer, `the worker: ${'error' in answer ? answer.error : ''}`)
      return { segments: answer.segments, ms: performance.now() - began, peak: Math.round(peak) }
    } finally {
      clearInterval(watch)
      killUtility(child)
    }
  }
  /** What was said, each sentence starting where the sound does */
  async function right(file: string, segments: TranscriptSegment[], lines: number) {
    const quiet = quietSpans(readSpeech(await readFile(file))).filter((q) => q.end - q.start > 1000)
    const heard = segments.map(({ text }) => text).join(' ')
    const count = (text: RegExp) => heard.match(text)?.length ?? 0
    assert(count(/make this button bigger/gi) === lines, `heard: ${heard}`)
    assert(count(/move that card over here/gi) === lines, `heard: ${heard}`)
    const starts = segments.filter(({ text }) => /^then/i.test(text)).map(({ start }) => start)
    const off = starts.map((at) => Math.min(...quiet.map(({ end }) => Math.abs(end - at))))
    const worst = Math.max(...off)
    assert(starts.length === lines && worst <= 100, `starts off by ${off.join(', ')} ms`)
    return `“Then”, after a 1.5 s pause, is at most ${worst} ms from where it's said`
  }

  const first = await hear(short)
  log(`     “${first.segments.map(({ text }) => text).join(' ')}”`)
  const timing = await right(short, first.segments, 1)
  log(
    `ok   ${seconds(await lengthOf(short))} of speech in ${seconds(first.ms)}, ${first.peak} MB at most; ${timing}`,
  )
  const whole = await hear(long)
  const longTiming = await right(long, whole.segments, 24)
  log(
    `ok   ${seconds(await lengthOf(long))} of speech in ${seconds(whole.ms)}, ${whole.peak} MB at most; ${longTiming}`,
  )
  assert(whole.peak < MEMORY_LIMIT_MB, `it took ${whole.peak} MB`)

  // On the installed Gui.exe, with its own fuses, the same worker answers on stdout.
  started = performance.now()
  const out = await new Promise<string>((resolve, reject) => {
    const child = spawnProcess(installed, [worker, ...args(short)], {
      extra: { ELECTRON_RUN_AS_NODE: '1' },
    })
    let said = ''
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      said += chunk
    })
    child.once('error', reject)
    child.once('close', (code) =>
      code === 0 ? resolve(said) : reject(new Error(`Gui.exe ended with ${code}: ${said}`)),
    )
  })
  const answer = JSON.parse(out) as SpeechAnswer
  assert('segments' in answer, `the installed Gui.exe: ${out}`)
  await right(short, answer.segments, 1)
  log(`ok   the installed Gui.exe says the same in ${seconds(performance.now() - started)}`)

  await speechModel.remove()
  assert(!existsSync(speechModel.folder), 'the model is still there after it was cleared')
  log('ok   the model is cleared')
}

app
  .whenReady()
  .then(main)
  .then(
    () => 0,
    (error: unknown) => {
      log(`FAIL ${error instanceof Error ? error.stack : String(error)}`)
      return 1
    },
  )
  .then((code) => {
    try {
      rmSync(data, { recursive: true, force: true, maxRetries: 5 })
    } catch {
      // A temporary folder
    }
    app.exit(code)
  })
