import { type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from 'react'
import type { SketchStroke } from '../../../shared/sketch'
import {
  type GuideOverlay,
  noteFieldMode,
  type PickOverlayState,
  type Point,
  type Rect,
} from '../../../shared/types'
import type { PickVoice } from '../../../shared/voice'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { motionMs, usePresence } from '../lib/motion'
import { Kbd } from '../lib/ui'
import {
  AreaLabel,
  DRAG_THRESHOLD,
  DraggedArea,
  isArea,
  isDrawable,
  Outline,
  PickedOutline,
  place,
  ResolvedOutline,
  rectBetween,
} from './area'
import { measureSpacing, type SpacingMeasurement, sameBox } from './measure'
import { fieldHasWords, PickNoteField, voiceFieldView } from './note-field'
import { RegionSketch, RegionSketchEditor } from './sketch'

const within = (at: Point, rect: Rect) =>
  at.x >= rect.x && at.y >= rect.y && at.x <= rect.x + rect.width && at.y <= rect.y + rect.height

/** A double-click's second click, until main says the system's interval (picker.ts) */
const SECOND_CLICK_MS = 400

const IDLE: PickOverlayState = {
  mode: 'idle',
  hover: null,
  picked: [],
  busy: false,
  scale: 1,
  run: 0,
}

/**
 * Picking, drawn over the preview (main/picker.ts lays this view over the page): the element
 * under the pointer with its name and size, what's been picked (numbered as the message box
 * numbers its markers), and an area being dragged out. A click picks the element, or drops it
 * when it's picked already; a drag picks the area as a screenshot; picking goes on after
 * either, and a new pick opens its field (note-field.tsx): a comment for the tab's chat, or a
 * note for an outside agent. A double-click on text edits it in place, in the page. The wheel
 * scrolls the page underneath; Esc ends picking.
 */
export function PickOverlay() {
  const [state, setState] = useState<PickOverlayState>(IDLE)
  const [drag, setDrag] = useState<{ start: Point; end: Point } | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [drawingId, setDrawingId] = useState<string | null>(null)
  /**
   * What's been drawn here, by pick. Drawing happens nowhere else, so this wins over the copy in
   * main's state, which may still be on its way back from an earlier stroke.
   */
  const [sketches, setSketches] = useState<ReadonlyMap<string, SketchStroke[]>>(new Map())
  const [draft, setDraft] = useState('')
  const [altHeld, setAltHeld] = useState(false)
  const editingRef = useRef<{ id: string | null; draft: string }>({ id: null, draft: '' })
  editingRef.current = { id: editingId, draft }
  const drawingRef = useRef<string | null>(null)
  drawingRef.current = drawingId
  const seenPromptSeq = useRef(0)
  const sentNoteEditing = useRef(false)
  const sentDrawing = useRef(false)
  /** A comment on its way into the chat: Return again doesn't send it twice */
  const sendingComment = useRef(false)
  /** Voice mode's comment, said into a pick's field (main/voice.ts) */
  const [voice, setVoice] = useState<PickVoice | null>(null)
  const voiceRef = useRef(voice)
  voiceRef.current = voice
  /** Pick whose Voice listening the user took over by typing, so late IPC doesn't overwrite edits */
  const heldLocallyRef = useRef<string | null>(null)
  /**
   * Without the tab's chat, an open field with words in it keeps the page: a press elsewhere
   * only closes it, and nothing under the pointer is outlined. An empty field never stops the
   * next pick (note-field.tsx `fieldHasWords`). As the keyboard handlers read it now, too.
   */
  const fieldKeeps =
    editingId !== null &&
    state.chat !== true &&
    fieldHasWords(voice?.id === editingId ? voice.field : null, draft)
  const keepsRef = useRef(fieldKeeps)
  keepsRef.current = fieldKeeps
  /** A comment is being said into pick `id`'s field, or waits to go from there. */
  const saying = (id: string | null) => {
    const current = voiceRef.current
    if (!id || current?.id !== id) return false
    return current.field.state === 'listening' || current.field.state === 'sending'
  }
  const press = useRef<{ start: Point; dragging: boolean; second: boolean } | null>(null)
  const pan = useRef<{
    id: number
    x: number
    y: number
    cx: number
    cy: number
    mode: 'detect' | 'screen' | 'client'
  } | null>(null)
  const [panning, setPanning] = useState(false)
  /**
   * Where a click last picked, and when: a second click there within the double-click
   * interval makes it a double-click, which edits the text there.
   */
  const clicked = useRef<{ at: Point; time: number } | null>(null)
  /** A press at `at` is a double-click's second: the click before it was there, just now. */
  const secondClick = (at: Point) => {
    const first = clicked.current
    clicked.current = null
    return (
      !!first &&
      performance.now() - first.time < (state.doubleClickMs ?? SECOND_CLICK_MS) &&
      Math.hypot(at.x - first.at.x, at.y - first.at.y) < DRAG_THRESHOLD
    )
  }
  const pending = useRef<{ at: Point | null; frame: number | null }>({ at: null, frame: null })

  useEffect(() => gui.onPickState(setState), [])

  // Voice mode's comment in a field: held words become the field's to fix; with nothing said,
  // or the words now the pick's note, the field closes, and the pick stays.
  // biome-ignore lint/correctness/useExhaustiveDependencies: dismissNote reads editingRef, and without saving reads nothing else.
  useEffect(
    () =>
      gui.onPickVoice((next) => {
        const currentId = editingRef.current.id
        const open = next !== null && next.id === currentId
        if (next?.field.state === 'closed') {
          heldLocallyRef.current = null
          setVoice(null)
          if (open) dismissNote(false)
          return
        }
        // User already took over by typing: don't let late pre-hold audio or main's hold echo
        // overwrite what they're editing.
        if (currentId !== null && heldLocallyRef.current === currentId) {
          if (next === null) return
          if (
            next.id === currentId &&
            (next.field.state === 'listening' ||
              next.field.state === 'sending' ||
              next.field.state === 'held')
          ) {
            return
          }
        }
        setVoice(next)
        if (open && next.field.state === 'held') setDraft(next.field.text)
      }),
    [],
  )

  // A new run of picking has no click before it to make a double-click with, and leaving
  // picking clears any in-progress drag or inline note state.
  useEffect(() => {
    void state.run
    clicked.current = null
    if (state.mode !== 'pick') {
      if (pan.current) {
        pan.current = null
        setPanning(false)
        gui.panPreview({ phase: 'end', dx: 0, dy: 0 })
      }
      press.current = null
      setDrag(null)
      setEditingId(null)
      setDrawingId(null)
      setAltHeld(false)
    }
  }, [state.mode, state.run])

  /** One hover a frame, the latest: main measures what's under it. */
  const hover = (at: Point | null) => {
    const queued = pending.current
    queued.at = at
    if (queued.frame !== null) return
    queued.frame = requestAnimationFrame(() => {
      queued.frame = null
      gui.pickHover(queued.at)
    })
  }

  // Open the field when main signals a newly landed pick. Where the tab has a chat, a click
  // still goes on to pick with it open, so a quick second click is still a double-click.
  // biome-ignore lint/correctness/useExhaustiveDependencies: hover only writes to a ref and schedules an IPC call; state.chat is read as it is then.
  useEffect(() => {
    if (state.mode !== 'pick') return
    const prompt = state.notePrompt
    if (!prompt || prompt.seq === seenPromptSeq.current) return
    const target = state.picked.find((each) => each.id === prompt.id)
    if (!target) return
    seenPromptSeq.current = prompt.seq
    heldLocallyRef.current = null
    if (!state.chat) clicked.current = null
    hover(null)
    setEditingId(target.id)
    setDraft(target.note ?? '')
  }, [state.mode, state.notePrompt, state.picked])

  // Close the popover or draw mode if the pick it's attached to was removed externally.
  useEffect(() => {
    if (editingId && !state.picked.some((each) => each.id === editingId)) {
      setEditingId(null)
    }
    if (
      drawingId &&
      !state.picked.some((each) => each.id === drawingId && each.kind === 'region')
    ) {
      setDrawingId(null)
    }
    // A pick that's gone may come back with its marker, and then main has its drawing.
    const gone = [...sketches.keys()].filter((id) => !state.picked.some((each) => each.id === id))
    if (gone.length > 0) setSketches(new Map([...sketches].filter(([id]) => !gone.includes(id))))
  }, [editingId, drawingId, sketches, state.picked])

  // Keep main aware of whether the note popover is open (focus + Escape ownership).
  useEffect(() => {
    const editing = state.mode === 'pick' && editingId !== null
    if (editing === sentNoteEditing.current) return
    sentNoteEditing.current = editing
    gui.setPickNoteEditing(editing)
  }, [state.mode, editingId])

  // Keep main aware of whether freehand drawing on a selected area is active (focus + Escape).
  useEffect(() => {
    const drawing = state.mode === 'pick' && drawingId !== null
    if (drawing === sentDrawing.current) return
    sentDrawing.current = drawing
    gui.setPickDrawing(drawing)
  }, [state.mode, drawingId])

  // What's typed and not saved yet goes to main for the toolbar's Send, apart from the saved
  // note: Esc still leaves that as it was.
  useEffect(() => {
    gui.setPickNoteDraft(
      state.mode === 'pick' && editingId !== null ? { id: editingId, text: draft } : null,
    )
  }, [state.mode, editingId, draft])

  const openNote = (id: string) => {
    if (id === 'pending') return
    const current = editingRef.current
    // A comment being said goes now, as at a click on the next thing.
    if (current.id !== id && saying(current.id)) gui.voiceComment('send')
    if (current.id && current.id !== id) {
      const prev = state.picked.find((each) => each.id === current.id)
      if (current.draft.trim() !== (prev?.note ?? '')) {
        gui.setPickNote(current.id, current.draft)
      }
    }
    const target = state.picked.find((each) => each.id === id)
    if (!target) return
    setDrawingId(null)
    heldLocallyRef.current = null
    clicked.current = null
    hover(null)
    setEditingId(id)
    setDraft(target.note ?? '')
  }

  const toggleDraw = (id: string) => {
    if (id === 'pending') return
    if (drawingRef.current === id) {
      setDrawingId(null)
      return
    }
    if (editingRef.current.id !== null) dismissNote(true)
    clicked.current = null
    hover(null)
    setDrawingId(id)
  }

  const saveNote = (id: string, value: string) => {
    heldLocallyRef.current = null
    gui.setPickNoteDraft(null)
    gui.setPickNote(id, value)
    setEditingId(null)
  }

  const submitNote = (id: string, value: string) => {
    heldLocallyRef.current = null
    gui.setPickNoteDraft(null)
    gui.setPickNote(id, value)
    gui.submitPickFeedback()
    setEditingId(null)
  }

  /**
   * The words go into the chat as a message, with everything picked; the field closes once
   * the chat takes them. Nothing typed, it closes and the pick stays. `spoken`: they were
   * said aloud (Voice mode), and held in the field to fix.
   */
  const sendComment = (id: string, value: string, other: boolean, spoken: boolean) => {
    if (!value.trim()) return saveNote(id, value)
    if (sendingComment.current) return
    sendingComment.current = true
    void gui
      .sendPageComment(value, { other, spoken })
      .then((taken) => {
        if (taken && editingRef.current.id === id) {
          heldLocallyRef.current = null
          setEditingId(null)
        }
      })
      .finally(() => {
        sendingComment.current = false
      })
  }

  const holdVoiceForTyping = (id: string, nextText: string) => {
    const currentVoice = voiceRef.current?.id === id ? voiceRef.current.field : null
    const hadWords = voiceFieldView(currentVoice, editingRef.current.draft).text.trim() !== ''
    heldLocallyRef.current = id
    gui.voiceComment('hold')
    setDraft(nextText)
    gui.setPickNoteDraft({ id, text: nextText })
    setVoice(hadWords ? { id, field: { state: 'held', text: nextText } } : null)
  }

  const dismissNote = (saveChanges: boolean) => {
    heldLocallyRef.current = null
    gui.setPickNoteDraft(null)
    const current = editingRef.current
    if (saveChanges && current.id) {
      const prev = state.picked.find((each) => each.id === current.id)
      if (current.draft.trim() !== (prev?.note ?? '')) {
        gui.setPickNote(current.id, current.draft)
      }
    }
    setEditingId(null)
  }

  const pointAt = (event: ReactPointerEvent): Point => ({
    x: Math.min(Math.max(event.clientX, 0), window.innerWidth),
    y: Math.min(Math.max(event.clientY, 0), window.innerHeight),
  })

  const endPan = () => {
    if (!pan.current) return
    pan.current = null
    setPanning(false)
    gui.panPreview({ phase: 'end', dx: 0, dy: 0 })
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button === 1) {
      event.preventDefault()
      pan.current = {
        id: event.pointerId,
        x: event.screenX,
        y: event.screenY,
        cx: event.clientX,
        cy: event.clientY,
        mode: 'detect',
      }
      setPanning(true)
      hover(null)
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        // Non-primary or synthetic pointers may decline capture; root div still receives moves.
      }
      gui.panPreview({ phase: 'start', dx: 0, dy: 0 })
      return
    }
    if (event.button !== 0) return
    if (drawingRef.current !== null) {
      setDrawingId(null)
      return
    }
    const start = pointAt(event)
    const second = secondClick(start)
    const open = editingRef.current.id
    if (open !== null) {
      // A comment being said goes at once, with what's picked so far. What's typed stays on
      // its pick as a note. Unless the field keeps the page, the press goes on (a pick, a
      // drag, a double-click's second), so the next comment starts at once, under an empty
      // field too; over the field's own element a click only closes it, as picking that again
      // would drop it. Where it keeps the page a press only closes the note.
      if (saying(open)) gui.voiceComment('send')
      dismissNote(true)
      // Its own: inside its box, unless the pointer was last over something else in there.
      // An area isn't dropped by a click in it, which picks what's there.
      const own = state.picked.find((each) => each.id === open && each.kind === 'element')?.rect
      const onOwn = !!own && within(start, own) && (!state.hover || sameBox(state.hover.rect, own))
      if (fieldKeeps || (onOwn && !second)) return
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    press.current = { start, dragging: false, second }
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const activePan = pan.current
    if (activePan && activePan.id === event.pointerId) {
      event.preventDefault()
      if ((event.buttons & 4) === 0) {
        endPan()
        return
      }
      const sdx = event.screenX - activePan.x
      const sdy = event.screenY - activePan.y
      const cdx = event.clientX - activePan.cx
      const cdy = event.clientY - activePan.cy
      if (activePan.mode === 'detect') {
        if (sdx !== 0 || sdy !== 0) activePan.mode = 'screen'
        else if (cdx !== 0 || cdy !== 0) activePan.mode = 'client'
        else return
      }
      activePan.x = event.screenX
      activePan.y = event.screenY
      activePan.cx = event.clientX
      activePan.cy = event.clientY
      const dx = activePan.mode === 'screen' ? sdx : cdx
      const dy = activePan.mode === 'screen' ? sdy : cdy
      if (dx === 0 && dy === 0) return
      gui.panPreview({ phase: 'move', dx, dy })
      return
    }
    if (fieldKeeps || drawingRef.current !== null) return
    if (event.altKey !== altHeld) setAltHeld(event.altKey)
    const at = pointAt(event)
    const pressed = press.current
    if (!pressed) return hover(at)
    const moved = Math.hypot(at.x - pressed.start.x, at.y - pressed.start.y)
    if (!pressed.dragging && moved < DRAG_THRESHOLD) return
    if (!pressed.dragging) {
      pressed.dragging = true
      // The element outline would only get in the way of the area.
      hover(null)
    }
    setDrag({ start: pressed.start, end: at })
  }

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pan.current?.id === event.pointerId) {
      event.preventDefault()
      endPan()
      return
    }
    const pressed = press.current
    press.current = null
    setDrag(null)
    if (!pressed || event.button !== 0) return
    const at = pointAt(event)
    const area = rectBetween(pressed.start, at)
    if (pressed.dragging && isArea(area)) {
      gui.pickArea(area)
    } else if (pressed.second) {
      gui.editPreviewText(pressed.start)
    } else {
      // Picks at once; a second click here soon after makes it a double-click.
      clicked.current = { at: pressed.start, time: performance.now() }
      gui.pickElement(pressed.start)
    }
    hover(at)
  }

  // Main gives this page the keyboard when picking starts; nothing in it has focus, so Esc is
  // heard on the window.
  // biome-ignore lint/correctness/useExhaustiveDependencies: dismissNote reads editingRef.
  useEffect(() => {
    if (state.mode !== 'pick') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Alt') {
        // A field open still measures, unless it keeps the page: the next click picks on.
        if (!keepsRef.current) setAltHeld(true)
        return
      }
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (drawingRef.current !== null) {
        setDrawingId(null)
        return
      }
      if (editingRef.current.id !== null) {
        dismissNote(false)
        return
      }
      if (press.current?.dragging) {
        // Esc mid-drag lets go of the area, and picking goes on.
        press.current = null
        setDrag(null)
        return
      }
      gui.stopSelecting()
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Alt') setAltHeld(false)
    }
    const onBlur = () => setAltHeld(false)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [state.mode])

  const drawingPick =
    drawingId !== null
      ? (state.picked.find((each) => each.id === drawingId && each.kind === 'region') ?? null)
      : null
  // The pick last drawn on: its toolbar shows until it has closed.
  const [lastDrawing, setLastDrawing] = useState(drawingPick)
  if (drawingPick && drawingPick !== lastDrawing) setLastDrawing(drawingPick)
  const toolsShown = usePresence(drawingPick !== null, motionMs('--motion-exit'))
  const drawnOn = drawingPick ?? (toolsShown ? lastDrawing : null)
  const sketchOf = (picked: PickOverlayState['picked'][number]) =>
    sketches.get(picked.id) ?? picked.sketch ?? []

  // Render strictly by explicit overlay mode so idle or pre-guide frames never fall through to
  // Design Mode's crosshair.
  if (state.mode === 'idle') return null
  if (state.mode === 'guide') return state.guide ? <Guide guide={state.guide} /> : null
  const area = drag ? rectBetween(drag.start, drag.end) : null
  const view = { width: window.innerWidth, height: window.innerHeight }
  const editingIndex =
    editingId !== null ? state.picked.findIndex((each) => each.id === editingId) : -1
  const editingPick = editingIndex >= 0 ? state.picked[editingIndex] : null
  const hoveredRect = state.hover?.rect ?? null
  // What's under the pointer, outlined under what's picked, so a badge there stays whole.
  // With a field open it still shows what a click would pick next, unless the field keeps the
  // page; under an empty field too, which the pointer goes through.
  const hovered = area || fieldKeeps || drawingPick ? null : (state.hover ?? null)
  // Something picked has its badge here and its marker in the message box. The label is for
  // what a click would pick; over what's picked it would only cover the badge.
  const hoveringPicked =
    hoveredRect !== null && state.picked.some((each) => sameBox(each.rect, hoveredRect))
  const pickedRef =
    hoveredRect && state.picked.length > 0
      ? [...state.picked].reverse().find((each) => !sameBox(each.rect, hoveredRect))
      : undefined
  const measureTarget = pickedRef?.rect ?? state.hover?.parentRect ?? null
  const spacing =
    altHeld && state.hover && measureTarget && !area && !fieldKeeps && !drawingPick
      ? measureSpacing(state.hover.rect, measureTarget, state.scale)
      : null
  const showTargetOutline = spacing !== null && !pickedRef

  return (
    <div
      role="application"
      aria-label="Design mode"
      onMouseDown={(event) => {
        // Prevent middle-click autoscroll on Windows/Linux.
        if (event.button === 1) event.preventDefault()
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => {
        endPan()
        press.current = null
        setDrag(null)
      }}
      onLostPointerCapture={() => {
        endPan()
      }}
      onAuxClick={(event) => {
        if (event.button === 1) event.preventDefault()
      }}
      onPointerLeave={() => {
        if (!press.current && !pan.current) hover(null)
      }}
      onWheel={(event) => {
        const lines = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1
        // Ctrl/⌘ + wheel zooms the preview's camera around the pointer, as over the page.
        if (event.ctrlKey || event.metaKey) {
          const deltaY = event.deltaY * lines
          if (deltaY !== 0)
            gui.zoomPreviewAt(
              { x: event.clientX, y: event.clientY },
              deltaY,
              event.ctrlKey,
              event.metaKey,
            )
          return
        }
        gui.pickWheel(
          { x: event.clientX, y: event.clientY },
          event.deltaX * lines,
          event.deltaY * lines,
        )
      }}
      onContextMenu={(event) => event.preventDefault()}
      className={cn(
        'fixed inset-0 overflow-hidden outline-none',
        panning ? 'cursor-grabbing' : area ? 'cursor-crosshair' : 'cursor-default',
      )}
    >
      {state.resolved?.map((item) => (
        <ResolvedOutline key={item.id} id={item.id} rect={item.rect} note={item.note} />
      ))}
      {hovered && <Outline rect={hovered.rect} kind="hover" />}
      {state.picked.map((picked) => (
        <PickedOutline
          key={picked.id}
          rect={picked.rect}
          number={picked.number}
          note={picked.note}
          drawn={sketchOf(picked).length > 0}
          editing={picked.id === editingId}
          drawing={picked.id === drawingId}
          onEditNote={picked.id === 'pending' ? undefined : () => openNote(picked.id)}
          onDraw={
            picked.kind === 'region' &&
            picked.id !== 'pending' &&
            (isDrawable(picked.rect) || sketchOf(picked).length > 0)
              ? () => toggleDraw(picked.id)
              : undefined
          }
        />
      ))}
      {state.picked.map((picked) => (
        <RegionSketch key={picked.id} rect={picked.rect} strokes={sketchOf(picked)} />
      ))}
      {drawnOn && (
        <RegionSketchEditor
          key={drawnOn.id}
          open={drawingPick !== null}
          number={drawnOn.number}
          rect={drawnOn.rect}
          room={view}
          strokes={sketchOf(drawnOn)}
          onChange={(strokes) => {
            setSketches((now) => new Map(now).set(drawnOn.id, strokes))
            gui.setPickSketch(drawnOn.id, strokes)
          }}
          onDone={() => setDrawingId(null)}
        />
      )}
      {hovered && !hoveringPicked && (
        <AreaLabel rect={hovered.rect} room={view}>
          {hovered.name && <span className="shrink-0 font-medium">{hovered.name}</span>}
          {hovered.component && (
            <span className="min-w-0 truncate opacity-75">{hovered.component}</span>
          )}
          <span className="shrink-0 tabular-nums opacity-75">{hovered.size}</span>
        </AreaLabel>
      )}
      {spacing && (
        <SpacingOverlay spacing={spacing} room={view} outlineTarget={showTargetOutline} />
      )}
      {area && <DraggedArea area={area} scale={state.scale} room={view} />}
      {editingPick && (
        <PickNoteField
          key={editingPick.id}
          number={editingPick.number}
          rect={editingPick.rect}
          room={view}
          value={draft}
          mode={noteFieldMode(state)}
          voice={voice?.id === editingPick.id ? voice.field : null}
          onChange={(value) => {
            setDraft(value)
            gui.setPickNoteDraft({ id: editingPick.id, text: value })
          }}
          onSave={(note) => saveNote(editingPick.id, note)}
          onSubmit={(note) => submitNote(editingPick.id, note)}
          onComment={(text, other) =>
            sendComment(
              editingPick.id,
              text,
              other,
              voice?.id === editingPick.id && voice.field.state === 'held',
            )
          }
          onVoice={(action) => gui.voiceComment(action)}
          onHoldType={(nextText) => holdVoiceForTyping(editingPick.id, nextText)}
          onCancel={() => dismissNote(false)}
          onRemove={() => {
            gui.setPickNoteDraft(null)
            setEditingId(null)
            gui.removePick(editingPick.id)
          }}
        />
      )}
    </div>
  )
}

/** Between the outline and the caption: 8px clear of the outline's 4px ring */
const CAPTION_GAP = 12
/** Between the caption and the view's edges */
const CAPTION_EDGE = 8
/** The caption's widest, and about its height for a line or two */
const CAPTION_WIDTH = 280
const CAPTION_HEIGHT = 64

/** How long the note on a held website stays after a click */
const HELD_NOTE_MS = 3000
/** Between the user's pointer and that note */
const HELD_NOTE_OFFSET = 16
/** How long the pointer shows a key the agent pressed */
const KEY_SHOWN_MS = 900
/** How long the click ring stays mounted: slightly past --motion-panel (220ms) */
const CLICK_RING_MS = 250
/** The agent's pointer fading in where it first shows: APPEAR_MS in src/main/input-pace.ts */
const POINTER_APPEAR_MS = 300

/**
 * The agent in the preview: its pointer gliding to each input's target, and in a walkthrough
 * (preview_point) what it points at, with its caption beside it. A click lets the page have the
 * pointer back, except on a website while the agent's turn uses it (`held`): there a click only
 * says so, and the page is left alone. The wheel still scrolls the page.
 */
function Guide({ guide }: { guide: GuideOverlay }) {
  const [announcementsReady, setAnnouncementsReady] = useState(false)
  useEffect(() => setAnnouncementsReady(true), [])
  // A caption on its own, with no input since, has no pointer.
  const target = guide.cursor ?? (guide.rect && center(guide.rect))
  const pressed = usePressedKey(guide.key)
  const clickRing = useClickRing(guide.clicks)
  const [heldNote, setHeldNote] = useState<Point | null>(null)
  useEffect(() => {
    if (!heldNote) return
    const timer = setTimeout(() => setHeldNote(null), HELD_NOTE_MS)
    return () => clearTimeout(timer)
  }, [heldNote])
  return (
    <div
      onPointerDown={(event) => {
        if (event.button === 1) return
        if (!guide.held) return gui.endGuide()
        setHeldNote({ x: event.clientX, y: event.clientY })
      }}
      data-guide={guide.held ? 'held' : ''}
      onWheel={(event) => {
        const lines = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1
        // Ctrl/⌘ + wheel zooms the preview's camera around the pointer, as over the page.
        if (event.ctrlKey || event.metaKey) {
          const deltaY = event.deltaY * lines
          if (deltaY !== 0)
            gui.zoomPreviewAt(
              { x: event.clientX, y: event.clientY },
              deltaY,
              event.ctrlKey,
              event.metaKey,
            )
          return
        }
        gui.pickWheel(
          { x: event.clientX, y: event.clientY },
          event.deltaX * lines,
          event.deltaY * lines,
        )
      }}
      className={cn(
        'fixed inset-0 overflow-hidden transition-opacity duration-(--motion-pop) ease-out motion-reduce:duration-(--motion-fade)',
        guide.leaving ? 'opacity-0' : 'opacity-100',
      )}
    >
      {/* Soft diffused gradient around the preview's four inner edges while the agent acts. */}
      <div
        aria-hidden="true"
        data-guide-edge=""
        className="pointer-events-none fixed inset-0 preview-agent-edge motion-safe:animate-fade-in motion-reduce:animate-row-fade"
      />
      {guide.rect && (
        <div
          // Its own key: one shared with the caption makes React lose the old outline on the
          // next step, and leave it on the page.
          key={`outline-${guide.step}`}
          data-guide-outline=""
          className="pointer-events-none absolute motion-safe:animate-fade-in motion-reduce:animate-row-fade rounded-sm border-2 border-accent ring-4 ring-accent-soft"
          style={place(guide.rect)}
        />
      )}
      <div role="status" aria-live="polite">
        {announcementsReady && guide.caption && (
          <div
            key={`caption-${guide.step}`}
            className="pointer-events-none absolute max-w-70 animate-row-in rounded-lg border border-line bg-overlay px-3 py-2 text-small text-fg shadow-popover motion-reduce:animate-row-fade"
            style={captionPlace(guide.rect)}
          >
            {guide.caption}
          </div>
        )}
      </div>
      {target && (
        <div
          aria-hidden="true"
          data-guide-pointer=""
          // Fades in where it first shows, over APPEAR_MS (main's input-pace.ts, which waits as
          // long), then glides as long as main waits for it (`glide`).
          className="pointer-events-none absolute top-0 left-0 transition-transform ease-in-out motion-safe:animate-fade-in motion-reduce:transition-none"
          style={{
            transform: `translate(${target.x}px, ${target.y}px)`,
            transitionDuration: `${guide.glide}ms`,
            animationDuration: `${POINTER_APPEAR_MS}ms`,
          }}
        >
          {clickRing !== null && (
            <span
              key={clickRing}
              className="absolute -top-4 -left-4 size-8 animate-click-ring rounded-full border-2 border-accent motion-reduce:hidden"
            />
          )}
          <svg
            width="18"
            height="18"
            viewBox="0 0 18 18"
            // The tip (2, 2) on the point, not the box's corner.
            className="-mt-0.5 -ml-0.5 drop-shadow-pointer"
            aria-hidden="true"
          >
            <path
              d="M2 2l4.5 14 2.7-6.8L16 6.5z"
              className="fill-accent stroke-knob"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
          </svg>
          <span className="absolute top-3.5 left-3 inline-flex items-center gap-1 rounded-full bg-accent px-1.5 py-0.5 text-caption font-medium whitespace-nowrap text-knob drop-shadow-pointer select-none">
            Gui
            {pressed && (
              <Kbd
                key={pressed.presses}
                data-guide-key=""
                tone="inherit"
                className="h-3.5 motion-safe:animate-fade-in"
              >
                {pressed.label}
              </Kbd>
            )}
          </span>
        </div>
      )}
      {heldNote && guide.held && (
        <div
          role="status"
          data-guide-held=""
          className="pointer-events-none absolute max-w-70 motion-safe:animate-fade-in motion-reduce:animate-row-fade rounded-lg border border-line bg-overlay px-3 py-2 text-small text-fg shadow-popover"
          style={notePlace(heldNote)}
        >
          The agent is using this website. Stop it to use it yourself.
        </div>
      )}
    </div>
  )
}

/** The key the agent pressed last, for KEY_SHOWN_MS after each press; null otherwise. */
function usePressedKey(key: GuideOverlay['key']) {
  const presses = key?.presses ?? 0
  const label = key?.label ?? ''
  const [shown, setShown] = useState<{ label: string; presses: number } | null>(null)
  // A key pressed before this pointer showed isn't news.
  const seen = useRef(presses)
  useEffect(() => {
    if (presses === seen.current) return
    seen.current = presses
    setShown({ label, presses })
    const timer = setTimeout(() => setShown(null), KEY_SHOWN_MS)
    return () => clearTimeout(timer)
  }, [presses, label])
  return shown
}

/** The click count to animate a ring for, for CLICK_RING_MS after each click; null otherwise. */
function useClickRing(clicks: number) {
  const [ring, setRing] = useState<number | null>(null)
  // A click that landed before this guide mounted isn't news, and never replays on remount.
  const seen = useRef(clicks)
  useEffect(() => {
    if (clicks === seen.current) return
    seen.current = clicks
    if (clicks <= 0) {
      setRing(null)
      return
    }
    setRing(clicks)
    const timer = setTimeout(() => setRing(null), CLICK_RING_MS)
    return () => clearTimeout(timer)
  }, [clicks])
  return ring
}

/** Beside the user's pointer, kept inside the view. */
function notePlace(at: Point) {
  const left = Math.min(at.x + HELD_NOTE_OFFSET, Math.max(8, window.innerWidth - CAPTION_WIDTH - 8))
  const below = at.y + HELD_NOTE_OFFSET
  if (below + CAPTION_HEIGHT <= window.innerHeight) return { top: below, left: Math.max(8, left) }
  return { bottom: window.innerHeight - at.y + HELD_NOTE_OFFSET, left: Math.max(8, left) }
}

/**
 * Under what's pointed at, like a tooltip, so it never hides the controls beside it (often the
 * walkthrough's next step); over it when there's no room under. It keeps clear of the
 * outline's ring and inside the view.
 */
function captionPlace(rect: Rect | null) {
  if (!rect) return { top: 12, left: 12 }
  const { innerWidth: width, innerHeight: height } = window
  const x = Math.min(
    Math.max(CAPTION_EDGE, rect.x),
    Math.max(CAPTION_EDGE, width - CAPTION_WIDTH - CAPTION_EDGE),
  )
  const below = height - CAPTION_EDGE - (rect.y + rect.height + CAPTION_GAP)
  const above = rect.y - CAPTION_GAP - CAPTION_EDGE
  if (below >= CAPTION_HEIGHT || (below >= above && below > 0))
    return { top: rect.y + rect.height + CAPTION_GAP, left: x }
  if (above >= CAPTION_HEIGHT) return { bottom: height - rect.y + CAPTION_GAP, left: x }
  // Bigger than the view: inside its top edge.
  return { top: Math.max(CAPTION_EDGE, rect.y + CAPTION_GAP), left: x }
}

const center = (rect: Rect): Point => ({
  x: Math.min(Math.max(rect.x + rect.width / 2, 0), window.innerWidth),
  y: Math.min(Math.max(rect.y + rect.height / 2, 0), window.innerHeight),
})

const MEASURE_CAP = 5
const MEASURE_LABEL_PAD = 14

/**
 * Figma-style Option-hover spacing redlines between the hovered element and either the last
 * picked element or its parent container. Invisible unless Option/Alt is held in Design Mode.
 */
function SpacingOverlay({
  spacing,
  room,
  outlineTarget,
}: {
  spacing: SpacingMeasurement
  room: { width: number; height: number }
  outlineTarget: boolean
}) {
  return (
    <div data-measure-overlay="" className="pointer-events-none fixed inset-0 overflow-hidden">
      {outlineTarget && (
        <div
          data-measure-target=""
          className="absolute border border-dashed border-danger/70"
          style={place(spacing.target)}
        />
      )}
      {spacing.guides.map((guide) => (
        <div
          key={`g-${guide.orientation}-${guide.x1}-${guide.y1}-${guide.x2}-${guide.y2}`}
          data-measure-guide=""
          className={
            guide.orientation === 'h'
              ? 'absolute border-t border-dashed border-danger/60'
              : 'absolute border-l border-dashed border-danger/60'
          }
          style={
            guide.orientation === 'h'
              ? {
                  left: guide.x1,
                  top: guide.y1,
                  width: Math.max(1, guide.x2 - guide.x1),
                  height: 0,
                }
              : {
                  left: guide.x1,
                  top: guide.y1,
                  width: 0,
                  height: Math.max(1, guide.y2 - guide.y1),
                }
          }
        />
      ))}
      {spacing.lines.map((line) => {
        const horiz = line.orientation === 'h'
        const len = Math.max(1, horiz ? line.x2 - line.x1 : line.y2 - line.y1)
        const midX = horiz ? (line.x1 + line.x2) / 2 : line.x1
        const midY = horiz ? line.y1 : (line.y1 + line.y2) / 2
        const labelX = Math.min(Math.max(midX, MEASURE_LABEL_PAD), room.width - MEASURE_LABEL_PAD)
        const labelY = Math.min(Math.max(midY, MEASURE_LABEL_PAD), room.height - MEASURE_LABEL_PAD)
        return (
          <div key={`l-${line.orientation}-${line.x1}-${line.y1}-${line.x2}-${line.y2}`}>
            <div
              data-measure-line={line.orientation}
              className="absolute bg-danger"
              style={
                horiz
                  ? { left: line.x1, top: line.y1, width: len, height: 1 }
                  : { left: line.x1, top: line.y1, width: 1, height: len }
              }
            />
            <div
              className="absolute bg-danger"
              style={
                horiz
                  ? {
                      left: line.x1,
                      top: line.y1 - Math.floor(MEASURE_CAP / 2),
                      width: 1,
                      height: MEASURE_CAP,
                    }
                  : {
                      left: line.x1 - Math.floor(MEASURE_CAP / 2),
                      top: line.y1,
                      width: MEASURE_CAP,
                      height: 1,
                    }
              }
            />
            <div
              className="absolute bg-danger"
              style={
                horiz
                  ? {
                      left: line.x2,
                      top: line.y1 - Math.floor(MEASURE_CAP / 2),
                      width: 1,
                      height: MEASURE_CAP,
                    }
                  : {
                      left: line.x1 - Math.floor(MEASURE_CAP / 2),
                      top: line.y2,
                      width: MEASURE_CAP,
                      height: 1,
                    }
              }
            />
            <div
              data-measure-label=""
              className="absolute -translate-x-1/2 -translate-y-1/2 rounded-sm bg-danger px-1 text-caption font-medium text-accent-fg tabular-nums shadow-raised"
              style={{ left: labelX, top: labelY }}
            >
              {line.px}
            </div>
          </div>
        )
      })}
    </div>
  )
}
