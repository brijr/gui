import { useEffect, useRef, useState } from 'react'
import {
  MAX_NARRATED_RECORDING_MS,
  MAX_RECORDING_MS,
  MAX_RECORDING_VIDEO_BYTES,
  NARRATED_RECORDING_FPS,
  RECORDING_FPS,
} from '../../../shared/bounded'
import type { WindowState } from '../../../shared/types'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { readableError } from '../lib/errors'
import { InlineError } from '../lib/field'
import { CircleDot, Mic, Square, X } from '../lib/icons'
import { menuPoint } from '../lib/menu-point'
import { Button, filledTo, HIT_AREA, IconButton, TIGHT_HIT_AREA } from '../lib/ui'
import { CoveredPicture, captureOptions, repeatPicture } from './covered-picture'
import { PointerOverlay } from './recording-pointer'
import { captureVoice, type Voice } from './recording-voice'
import { Unfold } from './tool-toggle'

/** Frames for the agent are at most this many pixels on their longer side. */
const FRAME_SIZE = 1568
/** The clip itself, as played back. */
const VIDEO_SIZE = 1920
/** How long a website that's still loading gets before its recording gives up. */
const WEBSITE_LOAD_MS = 10_000
/** How long a recording that has ended waits for its first video: seconds, on a busy computer. */
const FIRST_VIDEO_MS = 10_000
/** Whether the last recording was started with your voice: ⌥⌘R starts that kind again. */
const NARRATE_KEY = 'gui:narrate-recordings'

function savedNarrate() {
  try {
    return localStorage.getItem(NARRATE_KEY) === 'true'
  } catch {
    return false
  }
}

/** A recording in progress, for its timer and mic level */
interface Live {
  /** performance.now() when it started */
  started: number
  voice: Voice | null
}

/**
 * Stops the capture. Chromium holds on to its track for 30 seconds more, and with it whatever
 * `onended` holds: the whole recording.
 */
function releaseCapture(stream: MediaStream | null) {
  for (const track of stream?.getTracks() ?? []) {
    track.onended = null
    track.stop()
  }
}

/**
 * `unavailable`: why there's nothing to record (the toolbar's `captureBlocked`), or null.
 * `instant` and `scene`: how the time follows the toolbar, as a toggle's name does (Unfold).
 */
export function RecordButton({
  state,
  unavailable,
  ...motion
}: {
  state: WindowState
  unavailable: string | null
  instant: boolean
  scene: string
}) {
  const [phase, setPhase] = useState<'idle' | 'starting' | 'recording' | 'saving'>('idle')
  // Set once as it starts: the timer and the level redraw themselves, not the whole button.
  const [live, setLive] = useState<Live | null>(null)
  const [narrate, setNarrate] = useState(savedNarrate)
  const [error, setError] = useState<string | null>(null)
  /** Recording goes on, but without the user's voice: why */
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null)
  const stop = useRef<(() => void) | null>(null)
  const busy = useRef(false)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)

  useEffect(() => () => stop.current?.(), [])
  // A phone in the page's place: there's nothing more to record.
  const { target } = state.preview
  useEffect(() => {
    if (target !== 'web') stop.current?.()
  }, [target])
  const shown = error ?? voiceNotice
  const dismiss = () => {
    setError(null)
    setVoiceNotice(null)
  }
  useEffect(() => {
    if (!shown) return
    const clear = () => {
      setError(null)
      setVoiceNotice(null)
    }
    const timer = setTimeout(clear, 8000)
    // Like a notice, it goes with Esc or a click anywhere else.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) clear()
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) clear()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('pointerdown', onPointerDown)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pointerdown', onPointerDown)
    }
  }, [shown])

  const remember = (next: boolean) => {
    setNarrate(next)
    try {
      localStorage.setItem(NARRATE_KEY, String(next))
    } catch {}
  }

  /** Record's menu chose with your voice or without: remembered for ⌥⌘R. */
  const choose = (next: boolean) => {
    if (next === narrate) return
    remember(next)
    // This Mac's speech model downloads now, if it hasn't yet, while the clip records.
    if (next) void gui.prepareNarration().catch(() => undefined)
  }

  /** Record's menu, under it: Record, or Record with Voice. Main starts the one chosen. */
  const openMenu = () => {
    if (button.current) void gui.showRecordMenu(menuPoint(button.current), narrate)
  }

  const start = async (narrate: boolean) => {
    if (busy.current) return
    busy.current = true
    setPhase('starting')
    setError(null)
    setVoiceNotice(null)
    let id: string | null = null
    let stream: MediaStream | null = null
    let voice: Voice | null = null
    let interval: ReturnType<typeof setInterval> | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    let offs: (() => void)[] = []
    let failure: string | null = null
    // Leaving the tab takes this button away, and a start ends with it. A hidden page is only
    // captured once it's shown again: the start went on then, with no button to show or stop it.
    const left = new Promise<never>((_, reject) => {
      stop.current = () => reject(new Error('Preview changed while recording was starting.'))
    })
    left.catch(() => undefined)
    const unlessLeft = <T,>(step: Promise<T>) => Promise.race([left, step])
    try {
      const armed = await gui.startRecording(narrate)
      if (!armed) {
        // The speech model isn't here: a sheet offers it, and "Start recording" there comes back
        // here. Until then ⌥⌘R records without your voice, rather than asking each time.
        remember(false)
        stop.current = null
        busy.current = false
        setPhase('idle')
        return
      }
      id = armed.id
      const recordingId = id
      const onWebsite = armed.website
      if (armed.notice) setVoiceNotice(armed.notice)
      const capture = navigator.mediaDevices.getDisplayMedia(captureOptions)
      stream = await unlessLeft(capture).catch((cause: unknown) => {
        void capture.then(releaseCapture, () => undefined)
        throw cause
      })
      if (armed.narrated) {
        voice = await captureVoice().catch((cause: unknown) => {
          setVoiceNotice(
            cause instanceof Error && cause.name === 'NotAllowedError'
              ? 'Gui can’t use the microphone. Recording without your voice.'
              : `Recording without your voice: ${cause instanceof Error ? cause.message : 'the microphone is unavailable.'}`,
          )
          return null
        })
      }
      const narrated = voice !== null
      const maxDuration = narrated ? MAX_NARRATED_RECORDING_MS : MAX_RECORDING_MS
      const fps = narrated ? NARRATED_RECORDING_FPS : RECORDING_FPS
      const video = document.createElement('video')
      video.muted = true
      video.srcObject = stream
      const [picture] = stream.getVideoTracks()
      repeatPicture(picture, true)
      await unlessLeft(video.play())
      repeatPicture(picture, false)
      const canvas = document.createElement('canvas')
      // The page's frames with the pointer drawn on top: the clip records this canvas.
      const fit = Math.min(1, VIDEO_SIZE / Math.max(video.videoWidth, video.videoHeight, 1))
      canvas.width = Math.max(2, Math.round((video.videoWidth * fit) / 2) * 2)
      canvas.height = Math.max(2, Math.round((video.videoHeight * fit) / 2) * 2)
      // A website's clip begins with the first picture that has its fields covered.
      const website = onWebsite
        ? new CoveredPicture(video, canvas, () => gui.recordingCovered(recordingId))
        : null
      const ready = !website || (await unlessLeft(website.first(WEBSITE_LOAD_MS)))
      const current = await gui.getState()
      if (
        current.activeTab !== state.activeTab ||
        current.project?.root !== state.project?.root ||
        current.preview.target !== 'web' ||
        (onWebsite
          ? current.preview.website === null
          : !current.preview.visible ||
            !current.preview.selectable ||
            current.preview.website !== null)
      )
        throw new Error('Preview changed while recording was starting.')
      if (!ready) throw new Error('The website was still loading. Record again once it’s there.')
      const mimeType = (
        narrated
          ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
          : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
      ).find((type) => MediaRecorder.isTypeSupported(type))
      if (!mimeType) throw new Error('Video recording is unavailable.')

      const context = canvas.getContext('2d')
      const shrink = Math.min(1, FRAME_SIZE / Math.max(canvas.width, canvas.height))
      const still = document.createElement('canvas')
      still.width = Math.max(1, Math.round(canvas.width * shrink))
      still.height = Math.max(1, Math.round(canvas.height * shrink))
      const stillContext = still.getContext('2d')
      if (!context || !stillContext) throw new Error('Couldn’t capture preview frames.')
      // Canvas pixels per CSS pixel of the page: the capture is in device pixels.
      const unit = (canvas.width / Math.max(1, video.videoWidth)) * window.devicePixelRatio
      const pointer = new PointerOverlay()
      offs.push(
        gui.onRecordingCursor((cursor) => {
          if (cursor.id === recordingId) pointer.set(cursor)
        }),
      )
      const composed = canvas.captureStream(30)
      const tracks = [...composed.getVideoTracks(), ...(voice ? [voice.track] : [])]
      const recorder = new MediaRecorder(new MediaStream(tracks), {
        mimeType,
        videoBitsPerSecond: narrated ? 2_000_000 : 3_000_000,
      })
      let bytes = 0
      /** Video chunks on their way to main, in order */
      let saving: Promise<void> = Promise.resolve()
      let stopping = false
      let pending: Promise<void> = Promise.resolve()
      let capturing = false
      let last = -Infinity
      let fresh = true
      const started = performance.now()
      let durationMs = 0
      const finish = () => {
        if (stopping) return
        stopping = true
        // First of all: nothing said from here on is in the clip or written down.
        voice?.stop()
        durationMs = Math.min(maxDuration + 1000, Math.max(performance.now() - started, last))
        setLive(null)
        setPhase('saving')
        clearInterval(interval)
        clearTimeout(deadline)
        for (const off of offs) off()
        offs = []
        releaseCapture(stream)
        end(performance.now() + FIRST_VIDEO_MS)
      }
      /** Stops the recorder, once it has some video: stopped before that, it makes none at all. */
      const end = (giveUp: number) => {
        if (recorder.state === 'recording') {
          if (!bytes && !failure && performance.now() < giveUp) {
            // With sound, video is only written once another picture comes: the same one again.
            context.drawImage(canvas, 0, 0)
            recorder.requestData()
            setTimeout(end, 30, giveUp)
            return
          }
          recorder.stop()
        }
        voice?.dispose()
        for (const track of composed.getTracks()) track.stop()
      }
      stop.current = finish
      recorder.ondataavailable = (event) => {
        if (!event.data.size || failure) return
        bytes += event.data.size
        if (bytes > MAX_RECORDING_VIDEO_BYTES) {
          failure = 'Recording reached its size limit. Record a shorter clip.'
          finish()
          return
        }
        // Each second goes to main as it's made, so stopping a long clip doesn't gather all
        // of it here and copy it again.
        const data = event.data
        saving = saving
          .then(async () => {
            if (failure) return
            const accepted = await gui.saveRecordingVideo(
              recordingId,
              new Uint8Array(await data.arrayBuffer()),
            )
            if (!accepted && !failure) {
              failure = 'Recording stopped because the preview closed. Record again.'
              finish()
            }
          })
          .catch((cause: unknown) => {
            failure ??= readableError(cause) || 'Couldn’t save the recording.'
            finish()
          })
      }
      recorder.onerror = () => {
        failure = 'Couldn’t encode the recording.'
        finish()
      }
      recorder.onstop = async () => {
        try {
          await pending
          await saving
          const audio = voice ? await voice.finish().catch(() => null) : null
          if (failure) throw new Error(failure)
          // Release the capture before main gives the keyboard to the chat.
          video.srcObject = null
          await gui.finishRecording(
            recordingId,
            durationMs,
            performance.timeOrigin + started,
            audio,
          )
        } catch (cause) {
          await gui.discardRecording(recordingId).catch(() => undefined)
          setError(readableError(cause) || 'Couldn’t save the recording.')
        } finally {
          voice?.dispose()
          video.srcObject = null
          stop.current = null
          busy.current = false
          setLive(null)
          setPhase('idle')
        }
      }
      // A new frame from the page, or the pointer moved: draw it, and keep a still of it
      // for the agent at most `fps` times a second.
      const draw = () => {
        if (stopping) return
        const moved = pointer.takeChanged()
        if (!fresh && !moved) return
        fresh = false
        context.drawImage(website?.canvas ?? video, 0, 0, canvas.width, canvas.height)
        pointer.draw(context, canvas.width, canvas.height, unit)
        const at = Math.round((performance.now() - started) * 100) / 100
        if (capturing || at > maxDuration || at - last < 1000 / fps - 1) return
        capturing = true
        last = at
        stillContext.drawImage(canvas, 0, 0, still.width, still.height)
        pending = new Promise<Blob>((resolve, reject) =>
          still.toBlob(
            (blob) => (blob ? resolve(blob) : reject(new Error('Couldn’t encode a frame.'))),
            'image/jpeg',
            0.88,
          ),
        )
          .then(async (blob) => {
            const accepted = await gui.saveRecordingFrame(
              recordingId,
              at,
              new Uint8Array(await blob.arrayBuffer()),
            )
            if (!accepted && !stopping) {
              failure = 'Recording stopped because the preview closed. Record again.'
              finish()
            }
          })
          .catch((cause: unknown) => {
            failure ??= readableError(cause) || 'Couldn’t save frames.'
            finish()
          })
          .finally(() => {
            capturing = false
          })
      }
      const onFrame = () => {
        if (stopping) return
        fresh = true
        video.requestVideoFrameCallback(onFrame)
      }
      if (!website) video.requestVideoFrameCallback(onFrame)
      draw()
      recorder.start(1000)
      voice?.start()
      for (const track of stream.getTracks()) track.onended = finish
      offs.push(
        gui.onState((next) => {
          if (
            next.activeTab !== state.activeTab ||
            next.project?.root !== state.project?.root ||
            next.nameQuestion !== null ||
            // An app clip ends when a website opens over it; a website clip ends when it closes.
            (onWebsite
              ? next.preview.website === null
              : !next.preview.visible || !next.preview.selectable || next.preview.website !== null)
          )
            finish()
        }),
      )
      interval = setInterval(async () => {
        if (await website?.update()) fresh = true
        draw()
      }, 1000 / 30)
      deadline = setTimeout(finish, maxDuration)
      setLive({ started, voice })
      setPhase('recording')
    } catch (cause) {
      clearInterval(interval)
      clearTimeout(deadline)
      for (const off of offs) off()
      releaseCapture(stream)
      voice?.dispose()
      if (id) await gui.discardRecording(id).catch(() => undefined)
      stop.current = null
      busy.current = false
      setLive(null)
      setPhase('idle')
      setError(readableError(cause) || 'Couldn’t start recording.')
    }
  }

  // ⌥⌘R, or a choice in Record's menu, from main as a user gesture (window.ts
  // `recordPreview`): the menu says whether with your voice; ⌥⌘R does as last time.
  const toggle = useRef((_narrate: boolean | null) => {})
  toggle.current = (chosen) => {
    if (phase === 'recording') return stop.current?.()
    if (phase !== 'idle' || unavailable !== null) return
    if (chosen !== null) choose(chosen)
    void start(chosen ?? narrate)
  }
  useEffect(() => {
    const onRecord = (event: Event) => {
      const detail = (event as CustomEvent<{ narrate?: unknown } | null>).detail
      toggle.current(typeof detail?.narrate === 'boolean' ? detail.narrate : null)
    }
    window.addEventListener('gui:record', onRecord)
    return () => window.removeEventListener('gui:record', onRecord)
  }, [])

  const recording = phase === 'recording'
  const label = recording ? 'Stop preview recording' : 'Record preview'
  // The capture takes what the page draws, so what the clip leaves out goes from view as well.
  const covers =
    !recording && state.preview.website !== null
      ? 'Record this website. Until you stop, its form fields are black and embedded pages hidden, for you too.'
      : null
  const waiting = { idle: null, recording: null, starting: 'Starting…', saving: 'Saving…' }[phase]
  const blocked = unavailable !== null
  return (
    <div ref={root} className="relative no-drag flex min-w-0 items-center">
      {/* Record opens its menu: Record, or Record with Voice. While recording it's the danger
          button that stops it, with the time, which opens and shuts as a toggle's name does,
          and the mic's level beside it when your voice is in the clip. */}
      <div className="flex h-7 shrink-0 items-center">
        <Button
          ref={button}
          variant={recording ? 'danger' : 'ghost'}
          icon={recording ? Square : CircleDot}
          loading={waiting !== null}
          // With nothing to record it stays reachable, saying why (as the toolbar's other tools).
          aria-disabled={(blocked && !recording) || undefined}
          onClick={() => (recording ? stop.current?.() : !blocked && openMenu())}
          aria-haspopup={recording ? undefined : 'menu'}
          title={waiting ?? ((!recording && unavailable) || (covers ?? label))}
          aria-label={label}
          // Its keys in the tooltip, like the toolbar's other tools.
          shortcut={waiting ? undefined : 'recordPreview'}
          // The mark alone is the toolbar's 28px square, as its other tools.
          className={cn(
            HIT_AREA,
            'gap-0 px-[7px]',
            !recording && 'text-subtle',
            // Its spinner is all that says it's at work.
            waiting && 'aria-disabled:opacity-100',
          )}
        >
          <Unfold on={recording} {...motion} className="pr-[3px] pl-1.5 tabular-nums">
            {live && <Elapsed started={live.started} />}
          </Unfold>
        </Button>
        <Unfold on={recording && live?.voice != null} {...motion}>
          {live?.voice && <Level voice={live.voice} />}
        </Unfold>
      </div>
      {/* In the toolbar itself: anything hanging below it would sit under the preview, a
          native view drawn over this page. A long reason is cut short; its tooltip has it all. */}
      {shown && (
        <div className="ml-1.5 flex min-w-0 max-w-80 items-center gap-0.5 transition-opacity duration-(--motion-fade) starting:opacity-0">
          {error ? (
            <InlineError className="truncate">
              <span title={error}>Couldn’t record: {error}</span>
            </InlineError>
          ) : (
            <p role="status" title={shown} className="select-text truncate text-small text-warning">
              {shown}
            </p>
          )}
          <IconButton
            className={TIGHT_HIT_AREA}
            size="sm"
            icon={X}
            label="Dismiss"
            onClick={dismiss}
          />
        </div>
      )}
    </div>
  )
}

/**
 * Time since `started`, as m:ss, counting up: one width the whole recording (with tabular
 * digits), where "9s" to "10s" would widen the button. Only this redraws as they pass.
 */
function Elapsed({ started }: { started: number }) {
  const [seconds, setSeconds] = useState(() => Math.floor((performance.now() - started) / 1000))
  useEffect(() => {
    const tick = () => setSeconds(Math.floor((performance.now() - started) / 1000))
    const timer = setInterval(tick, 250)
    return () => clearInterval(timer)
  }, [started])
  return <>{`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`}</>
}

/** What the level shows in silence: a dot, as long as the 24px bar is tall (4px). */
const SILENT = 4 / 24

/** The mic is hearing them: a level that moves as they talk, set on the bar without a render. */
function Level({ voice }: { voice: Voice }) {
  const bar = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const timer = setInterval(() => {
      if (bar.current) bar.current.style.transform = filledTo(SILENT + (1 - SILENT) * voice.level())
    }, 1000 / 8)
    return () => clearInterval(timer)
  }, [voice])
  return (
    <span
      role="img"
      aria-label="Microphone on"
      title="Recording your voice"
      className="flex h-7 items-center gap-1 pr-1 text-danger"
    >
      <Mic className="size-3.5" aria-hidden="true" />
      <span className="h-1 w-6 overflow-hidden rounded-full bg-hover">
        <span
          ref={bar}
          style={{ transform: filledTo(SILENT) }}
          className="block h-full w-full rounded-full bg-current transition-transform"
        />
      </span>
    </span>
  )
}
