import { EventEmitter } from 'node:events'
import { mkdir, open, rm, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import type { SpeechModelState } from '../shared/types'
import { replaceFile } from './atomic-file'
import { type Ask, askLikeTheSystem, download, type MayFetch, NoConnection } from './download'
import { DetailedError } from './errors'

/**
 * The speech model that turns a narrated recording into text on Windows, where the system has
 * none to offer: NVIDIA's Parakeet TDT 0.6b v3, for sherpa-onnx (speech-engine.ts). It's large,
 * so nobody gets it unless they ask for it, the first time they pick Record with Voice; it's
 * kept in Gui's data folder until they clear it in Settings → Storage.
 */

export interface ModelFile {
  name: string
  bytes: number
  sha256: string
}

/** One revision of one repository, and what each file in it hashes to: nothing else is kept. */
const SOURCE =
  'https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/47ae16ffe8296c615b38407145d645adf5f9e8c0'
const FILES: ModelFile[] = [
  {
    name: 'tokens.txt',
    bytes: 93_939,
    sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d',
  },
  {
    name: 'joiner.int8.onnx',
    bytes: 6_355_277,
    sha256: 'cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98',
  },
  {
    name: 'decoder.int8.onnx',
    bytes: 11_845_274,
    sha256: '0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5',
  },
  {
    name: 'encoder.int8.onnx',
    bytes: 653_312_901,
    sha256: '269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8',
  },
]
const ENGINE = process.arch === 'arm64' ? 'sherpa-onnx-win-arm64' : 'sherpa-onnx-win-x64'

/** Hugging Face, and where it keeps its large files */
export const mayFetchModel: MayFetch = ({ protocol, hostname, port, username, password }) =>
  protocol === 'https:' &&
  !port &&
  !username &&
  !password &&
  (hostname === 'huggingface.co' || hostname.endsWith('.hf.co'))

/** The languages Parakeet knows: 25, all European. It tells them apart by itself. */
const LANGUAGES = new Set(
  'bg hr cs da nl en et fi fr de el hu it lv lt mt pl pt ro sk sl es sv ru uk'.split(' '),
)

/** The language of `locale`, by its English name, when Parakeet doesn't know it; null when it does. */
export function unknownLanguage(locale: string): string | null {
  const language = locale.toLowerCase().split(/[-_]/)[0]
  if (!language || LANGUAGES.has(language)) return null
  return new Intl.DisplayNames(['en'], { type: 'language' }).of(language) ?? locale
}

const CHECKED = 'The download wasn’t what Gui expected, so Gui didn’t keep it. Try again.'
const OFFLINE =
  'Gui couldn’t download the speech model. Check your internet connection, then try again.'
const FAILED = 'Gui couldn’t download the speech model. Try again later.'
/** Room left over once it's here */
const SPARE_BYTES = 200e6
const PROGRESS_INTERVAL_MS = 150

const size = (bytes: number) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`
const FULL = 'There isn’t enough space on your disk for the speech model.'
const noRoom = (needs: number, free: number) =>
  `${FULL} It needs ${size(needs)}, and ${size(free)} is free.`

function whyNot(error: unknown): string {
  if (error instanceof DetailedError) return error.message
  if (error instanceof NoConnection) return OFFLINE
  const { code } = error as { code?: unknown }
  return code === 'ENOSPC' || code === 'EDQUOT' ? FULL : FAILED
}

/** Where the model comes from and goes; the tests give their own. */
export interface SpeechModelOptions {
  /** This computer has an engine to run it */
  supported: boolean
  folder: () => string
  source: string
  files: ModelFile[]
  mayFetch: MayFetch
  ask: Ask
  /** Bytes free on the disk `folder` is on */
  free: (folder: string) => Promise<number>
  locale: () => string
}

export class SpeechModel extends EventEmitter<{ change: [] }> {
  private status: SpeechModelState['status'] = 'missing'
  private error: string | null = null
  private received = 0
  private telling: NodeJS.Timeout | undefined
  private getting: { stop: AbortController; done: Promise<void> } | null = null
  private removing: Promise<void> = Promise.resolve()

  constructor(private readonly options: SpeechModelOptions) {
    super()
  }

  get supported() {
    return this.options.supported
  }

  get folder() {
    return this.options.folder()
  }

  get state(): SpeechModelState {
    return {
      status: this.status,
      received: this.received,
      total: this.total,
      error: this.error,
      unknownLanguage: unknownLanguage(this.options.locale()),
    }
  }

  private get total() {
    return this.options.files.reduce((sum, { bytes }) => sum + bytes, 0)
  }

  /** What `ready` said last, without looking again */
  get here() {
    return this.status === 'ready'
  }

  /** Whether all of it is here. Each file was checked as it came, before it got its name. */
  async ready(): Promise<boolean> {
    if (this.getting) return false
    for (const file of this.options.files)
      if ((await this.bytesOf(file.name)) !== file.bytes) {
        if (this.status === 'ready') this.set('missing')
        return false
      }
    this.set('ready')
    return true
  }

  /** Downloads what's missing. What an earlier try got is kept, and it goes on from there. */
  download(): Promise<void> {
    if (!this.getting) {
      const stop = new AbortController()
      const done = this.get(stop.signal).finally(() => {
        if (this.getting?.stop === stop) this.getting = null
      })
      this.getting = { stop, done }
    }
    return this.getting.done
  }

  /** Gui is quitting: what's here so far waits for the next time. */
  dispose() {
    this.getting?.stop.abort()
  }

  /** Stops the download, and deletes the model, or as much of it as there is. */
  async remove() {
    const { getting } = this
    getting?.stop.abort()
    await getting?.done
    this.received = 0
    this.set('missing')
    const removed = rm(this.folder, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    })
    // A download that starts meanwhile waits for it.
    this.removing = removed.catch(() => undefined)
    await removed
  }

  private async get(signal: AbortSignal) {
    this.set('downloading')
    const { files, source } = this.options
    try {
      await this.removing
      await mkdir(this.folder, { recursive: true })
      const here = await Promise.all(files.map((file) => this.kept(file)))
      let before = here.reduce((sum, bytes) => sum + bytes, 0)
      this.received = before
      this.emit('change')
      const needs = this.total - before + SPARE_BYTES
      const free = await this.options.free(this.folder)
      if (free < needs) throw new DetailedError(noRoom(needs, free), null)
      for (const [index, file] of files.entries()) {
        signal.throwIfAborted()
        if (here[index] === file.bytes) continue
        before -= here[index]
        await this.fetch(`${source}/${file.name}`, file, before, signal)
        before += file.bytes
      }
      this.received = before
      this.set('ready')
    } catch (error) {
      if (signal.aborted) return this.set('missing')
      console.error('[gui] no speech model', error)
      this.set('failed', whyNot(error))
    }
  }

  private async fetch(url: string, file: ModelFile, before: number, signal: AbortSignal) {
    const part = this.path(`${file.name}.part`)
    const digest = await download(url, part, {
      what: 'the speech model',
      algorithm: 'sha256',
      encoding: 'hex',
      maxBytes: file.bytes,
      mayFetch: this.options.mayFetch,
      ask: this.options.ask,
      resume: true,
      signal,
      onProgress: ({ received }) => this.progress(before + received),
    })
    if (digest !== file.sha256) {
      await rm(part, { force: true })
      throw new DetailedError(CHECKED, null)
    }
    // On the disk before it has its name: having its name is what says it's whole.
    const handle = await open(part, 'r+')
    await handle.sync().finally(() => handle.close())
    await replaceFile(part, this.path(file.name))
  }

  /** How much of `file` is here, whole or in part. */
  private async kept({ name, bytes }: ModelFile): Promise<number> {
    if ((await this.bytesOf(name)) === bytes) return bytes
    const part = await this.bytesOf(`${name}.part`)
    if (part < bytes) return part
    await rm(this.path(`${name}.part`), { force: true })
    return 0
  }

  private bytesOf(name: string) {
    return stat(this.path(name)).then(
      ({ size }) => size,
      () => 0,
    )
  }

  private path(name: string) {
    return join(this.folder, name)
  }

  /** Says how far it is, but not for every piece. The last one counts: nothing more may come. */
  private progress(received: number) {
    this.received = received
    this.telling ??= setTimeout(() => {
      this.telling = undefined
      this.emit('change')
    }, PROGRESS_INTERVAL_MS)
  }

  private set(status: SpeechModelState['status'], error: string | null = null) {
    if (status === this.status && error === this.error) return
    clearTimeout(this.telling)
    this.telling = undefined
    this.status = status
    this.error = error
    this.emit('change')
  }
}

/** What the e2e tests put in the model's place. */
interface TestModel {
  source: string
  files: ModelFile[]
  engine: string
  locale: string
  free?: number
}

/** Tests only: an unpackaged build gets a model from a server of theirs on this machine. */
function testModel(): TestModel | null {
  const given = app.isPackaged ? undefined : process.env.GUI_E2E_SPEECH_MODEL
  return given ? (JSON.parse(given) as TestModel) : null
}

const test = testModel()

/** The native code that runs the model: a package only the Windows build has */
export const SPEECH_ENGINE = test?.engine ?? ENGINE

export const speechModel = new SpeechModel({
  supported: test !== null || process.platform === 'win32',
  folder: () => join(app.getPath('userData'), 'speech', 'parakeet-tdt-0.6b-v3'),
  source: test?.source ?? SOURCE,
  files: test?.files ?? FILES,
  mayFetch: test ? ({ origin }) => origin === new URL(test.source).origin : mayFetchModel,
  ask: askLikeTheSystem,
  free: async (folder) => {
    if (test?.free !== undefined) return test.free
    const { bavail, bsize } = await statfs(folder)
    return bavail * bsize
  },
  locale: () => test?.locale ?? app.getPreferredSystemLanguages()[0] ?? app.getLocale(),
})
