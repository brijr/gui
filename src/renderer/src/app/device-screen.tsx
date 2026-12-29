import {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  deviceFromView,
  deviceRectFromPoints,
  deviceRectFromView,
  type ViewPoint,
  viewPoint,
  viewPointFrom,
  viewRectFrom,
  viewRectFromDevice,
} from '../../../shared/coords'
import {
  DEVICE_NEED_KEY,
  DEVICE_PORT,
  DEVICE_UNDRAWN,
  type DeviceFrame,
  type DeviceInput,
  type DeviceKind,
  type RunningDevice,
} from '../../../shared/device'
import { noteFieldMode, type PhonePicks, type Point, type Rect } from '../../../shared/types'
import { gui } from '../lib/api'
import { Button } from '../lib/ui'
import { DRAG_THRESHOLD, DraggedArea, isArea, PickedOutline, rectBetween } from '../pick/area'
import { fieldHasWords, PickNoteField } from '../pick/note-field'
import { DeviceFrame as FrameEdge } from './device-frame'
import { ANDROID_TRIES, FramePainter } from './device-frames'
import {
  devicePixelAt,
  POINTER,
  pastedText,
  placeDevice,
  typedText,
  WheelDrag,
} from './device-view'

/** A wheel's line, for one that counts in lines (the event's `deltaMode`) */
const LINE = 16

/**
 * A phone's screen in the web preview's place, and the pointer, wheel and keys (while it has
 * the keyboard) that go to it.
 */
export function DeviceScreen({
  device,
  kind = 'iphone',
  session,
  selecting,
  agentActive = false,
  picks,
  views,
}: {
  device: RunningDevice
  kind?: DeviceKind
  session: string
  /** Design mode is on: a drag picks an area, and the phone gets none of it */
  selecting: boolean
  agentActive?: boolean
  /** What's been picked there */
  picks: PhonePicks
  /** A click picks a view: it's an Expo app's screen */
  views: boolean
}) {
  const area = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const { screen, scale } = device

  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    const measure = () => setSize({ width: el.clientWidth, height: el.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(
    () => (canvas.current ? watch(session, canvas.current, kind) : undefined),
    [session, kind],
  )

  const placed = placeDevice(device, { x: 0, y: 0, ...size }, kind)
  const { bounds, radius } = placed
  // As they are now, for the wheel's listener and a press that outlasts a render.
  const now = useRef({ placed, device, session })
  now.current = { placed, device, session }
  const pressed = useRef(false)

  const send = (input: DeviceInput) => gui.deviceInput(now.current.session, input)
  const pixel = (event: { offsetX: number; offsetY: number }) =>
    devicePixelAt(
      viewPoint(event.offsetX, event.offsetY),
      now.current.placed.scale,
      now.current.device.screen,
    )

  const wheel = useRef<WheelDrag | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `send` reads what's current; another screen starts over.
  useEffect(() => {
    const drag = new WheelDrag({ screen, scale }, send)
    wheel.current = drag
    return () => drag.end()
  }, [session, screen.width, screen.height, scale])

  const touch = (phase: 'down' | 'move' | 'up', event: ReactPointerEvent) =>
    send({ kind: 'touch', phase, pointer: POINTER, at: pixel(event.nativeEvent) })
  const release = (event: ReactPointerEvent) => {
    if (!pressed.current) return
    pressed.current = false
    touch('up', event)
  }

  return (
    <div ref={area} className="absolute inset-0 overflow-clip">
      <FrameEdge
        rect={bounds}
        radius={radius}
        name={device.name}
        agentActive={agentActive}
        trailing={
          <Button
            variant="ghost"
            size="sm"
            className="-mr-2 shrink-0"
            onClick={() => send({ kind: 'key', key: 'home' })}
          >
            Home
          </Button>
        }
      />
      <canvas
        ref={canvas}
        aria-label={`${device.name} screen`}
        tabIndex={0}
        inert={selecting}
        data-device-screen=""
        className="absolute touch-none bg-surface"
        style={{
          left: bounds.x,
          top: bounds.y,
          width: bounds.width,
          height: bounds.height,
          borderRadius: radius,
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 || pressed.current) return
          wheel.current?.end()
          pressed.current = true
          event.currentTarget.setPointerCapture(event.pointerId)
          touch('down', event)
        }}
        onPointerMove={(event) => pressed.current && touch('move', event)}
        onPointerUp={(event) => event.button === 0 && release(event)}
        onPointerCancel={release}
        onLostPointerCapture={release}
        onWheel={(event) => {
          // With ⌃ it's a pinch, which the phone doesn't get.
          if (pressed.current || event.ctrlKey) return
          const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? LINE : 1
          const delta = viewPoint(event.deltaX * unit, event.deltaY * unit)
          wheel.current?.wheel(pixel(event.nativeEvent), deviceFromView(delta, placed.scale))
        }}
        onKeyDown={(event) => {
          const text = typedText(event.nativeEvent)
          if (text === null) return
          // Typed: not the chrome's own keys (⇧R), nor the page's.
          event.preventDefault()
          send({ kind: 'text', text })
        }}
        onPaste={(event) => {
          event.preventDefault()
          const text = pastedText(event.clipboardData.getData('text/plain'))
          if (text) send({ kind: 'text', text })
        }}
      />
      {selecting && (
        <AreaPick
          bounds={bounds}
          room={size}
          radius={radius}
          device={device}
          scale={placed.scale}
          picks={picks}
          onView={
            views
              ? (at) => gui.pickDeviceView(session, devicePixelAt(at, placed.scale, screen))
              : null
          }
          onArea={(area) =>
            gui.pickDeviceArea(session, deviceRectFromView(viewRectFrom(area), placed.scale))
          }
        />
      )}
    </div>
  )
}

/**
 * Design mode over the phone's screen at `bounds`, as over the page (pick/overlay.tsx): a drag
 * picks an area, and a click a view where it's an app whose views Gui finds. A new pick opens
 * its field, beside it within `room` (the phone's whole area). `scale` is view pixels per
 * device pixel.
 */
function AreaPick({
  bounds,
  room,
  radius,
  device,
  scale,
  picks,
  onView,
  onArea,
}: {
  bounds: Rect
  room: { width: number; height: number }
  radius: number
  device: RunningDevice
  scale: number
  picks: PhonePicks
  onView: ((at: ViewPoint) => void) | null
  onArea: (area: Rect) => void
}) {
  const overlay = useRef<HTMLDivElement>(null)
  const press = useRef<{ start: Point; dragging: boolean } | null>(null)
  const [area, setArea] = useState<Rect | null>(null)
  const field = useNoteField(picks, () => overlay.current?.focus({ preventScroll: true }))

  // Esc is heard here.
  useEffect(() => overlay.current?.focus({ preventScroll: true }), [])

  /** Where a pick is drawn over the screen, in view pixels from its corner */
  const placeOf = (rect: Rect) =>
    viewRectFromDevice(deviceRectFromPoints(viewRectFrom(rect), device.scale), scale)
  const editing = picks.picked.find(({ id }) => id === field.id)
  const placed = editing && placeOf(editing.rect)

  const pointAt = (event: ReactPointerEvent): Point => {
    const corner = event.currentTarget.getBoundingClientRect()
    return {
      x: Math.min(Math.max(event.clientX - corner.left, 0), bounds.width),
      y: Math.min(Math.max(event.clientY - corner.top, 0), bounds.height),
    }
  }
  const letGo = () => {
    press.current = null
    setArea(null)
  }

  return (
    <div
      ref={overlay}
      role="application"
      aria-label="Design mode"
      tabIndex={-1}
      data-device-pick=""
      className="absolute cursor-crosshair touch-none outline-none"
      style={{
        left: bounds.x,
        top: bounds.y,
        width: bounds.width,
        height: bounds.height,
        borderRadius: radius,
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        const start = pointAt(event)
        // What's typed stays on its pick as a note. With a chat, or with nothing typed, the
        // press goes on to pick, so the next comment starts at once, under an empty field
        // too (it lets the pointer through); over the field's own view it only closes the
        // field, as picking that again would drop it.
        if (editing && placed) {
          const keeps = !picks.chat && fieldHasWords(null, field.draft)
          field.close(true)
          if (keeps || (editing.kind === 'element' && within(start, placed))) return
        }
        event.currentTarget.setPointerCapture(event.pointerId)
        press.current = { start, dragging: false }
      }}
      onPointerMove={(event) => {
        const pressed = press.current
        if (!pressed) return
        const at = pointAt(event)
        const moved = Math.hypot(at.x - pressed.start.x, at.y - pressed.start.y)
        if (!pressed.dragging && moved < DRAG_THRESHOLD) return
        pressed.dragging = true
        setArea(rectBetween(pressed.start, at))
      }}
      onPointerUp={(event) => {
        const pressed = press.current
        if (!pressed || event.button !== 0) return
        letGo()
        const picked = rectBetween(pressed.start, pointAt(event))
        if (pressed.dragging && isArea(picked)) onArea(picked)
        else if (!picks.busy) onView?.(viewPointFrom(pressed.start))
      }}
      onPointerCancel={letGo}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        // Focus mode's Esc is for later.
        event.preventDefault()
        // Mid-drag it lets go of the area, and picking goes on.
        if (press.current?.dragging) letGo()
        else gui.stopSelecting()
      }}
    >
      {picks.picked.map(({ id, number, rect, note }) => (
        <PickedOutline
          key={id}
          number={number}
          rect={placeOf(rect)}
          note={note}
          editing={id === field.id}
          onEditNote={() => field.open(id)}
        />
      ))}
      {area && (
        <DraggedArea area={area} scale={scale * device.scale} room={bounds} radius={radius} />
      )}
      {editing && placed && (
        // Beside the pick, in the phone's whole area rather than only over its screen.
        <div className="absolute" style={{ left: -bounds.x, top: -bounds.y }}>
          <PickNoteField
            key={editing.id}
            number={editing.number}
            rect={{ ...placed, x: placed.x + bounds.x, y: placed.y + bounds.y }}
            room={room}
            value={field.draft}
            mode={noteFieldMode(picks)}
            onChange={field.change}
            onSave={(note) => field.save(editing.id, note)}
            onSubmit={(note) => field.submit(editing.id, note)}
            onComment={(text, other) => field.comment(editing.id, text, other)}
            onCancel={() => field.close(false)}
            onRemove={() => field.remove(editing.id)}
          />
        </div>
      )}
    </div>
  )
}

/**
 * The phone's pick field, as the page's overlay keeps it (pick/overlay.tsx): it opens on each
 * new pick main names (`PhonePicks.prompt`), or a badge's click, and main hears what's typed
 * for the toolbar's Send. `refocus` gives the keyboard back to the screen once it closes, so Esc
 * still ends picking.
 */
function useNoteField(picks: PhonePicks, refocus: () => void) {
  const [id, setId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const seen = useRef(0)
  const sending = useRef(false)
  const now = useRef({ id, draft, picks })
  now.current = { id, draft, picks }

  const openOn = (target: string) => {
    const pick = now.current.picks.picked.find((each) => each.id === target)
    if (!pick) return
    setId(target)
    setDraft(pick.note ?? '')
  }

  const prompt = picks.prompt
  // biome-ignore lint/correctness/useExhaustiveDependencies: openOn reads what's current.
  useEffect(() => {
    if (!prompt || prompt.seq === seen.current) return
    seen.current = prompt.seq
    openOn(prompt.id)
  }, [prompt])

  // The pick went (Clear, or it was sent): its field goes with it.
  useEffect(() => {
    if (id !== null && !picks.picked.some((each) => each.id === id)) setId(null)
  }, [id, picks.picked])

  useEffect(() => {
    gui.setPickNoteDraft(id === null ? null : { id, text: draft })
  }, [id, draft])

  const shut = () => {
    setId(null)
    refocus()
  }
  /** `keep`: what's typed is kept as the pick's note */
  const close = (keep: boolean) => {
    const { id: open, draft: typed, picks: current } = now.current
    if (open === null) return
    gui.setPickNoteDraft(null)
    const note = current.picked.find((each) => each.id === open)?.note ?? ''
    if (keep && typed.trim() !== note) gui.setPickNote(open, typed)
    shut()
  }
  const save = (target: string, note: string) => {
    gui.setPickNoteDraft(null)
    gui.setPickNote(target, note)
    shut()
  }
  return {
    id,
    draft,
    open: (target: string) => {
      if (now.current.id !== null && now.current.id !== target) close(true)
      openOn(target)
    },
    close,
    change: (value: string) => setDraft(value),
    save,
    submit: (target: string, note: string) => {
      save(target, note)
      gui.submitPickFeedback()
    },
    comment: (target: string, text: string, other: boolean) => {
      if (!text.trim()) return save(target, text)
      if (sending.current) return
      sending.current = true
      void gui
        .sendPageComment(text, { other })
        .then((taken) => {
          if (taken && now.current.id === target) shut()
        })
        .finally(() => {
          sending.current = false
        })
    },
    remove: (target: string) => {
      gui.setPickNoteDraft(null)
      shut()
      gui.removePick(target)
    },
  }
}

const within = (at: Point, rect: Rect) =>
  at.x >= rect.x && at.y >= rect.y && at.x <= rect.x + rect.width && at.y <= rect.y + rect.height

/** Draws a phone's frames on `canvas` until told to stop (shared/device.ts). */
function watch(session: string, canvas: HTMLCanvasElement, kind: DeviceKind) {
  let port: MessagePort | null = null
  const painter = new FramePainter(
    canvas,
    () => port?.postMessage(DEVICE_UNDRAWN),
    () => port?.postMessage(DEVICE_NEED_KEY),
    Date.now,
    kind === 'android' ? ANDROID_TRIES : 1,
  )
  const onPort = (event: MessageEvent) => {
    if (event.source !== window || event.data?.type !== DEVICE_PORT) return
    if (event.data.session !== session) return
    const opened = event.ports[0]
    if (!opened) return
    // Stay listening so a newer port replaces an earlier one (e.g. React StrictMode double-effect
    // sends two watchDevice calls; the first port arrives already closed before the live second one).
    if (port) {
      port.onmessage = null
      port.close()
    }
    port = opened
    opened.onmessage = ({ data: frame }: MessageEvent<DeviceFrame>) => {
      void painter.draw(frame).finally(() => opened.postMessage(null))
    }
  }
  window.addEventListener('message', onPort)
  gui.watchDevice(session)
  return () => {
    window.removeEventListener('message', onPort)
    port?.close()
    painter.close()
  }
}
