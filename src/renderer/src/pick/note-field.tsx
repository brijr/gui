import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { MAX_PICK_NOTE_CHARS } from '../../../shared/bounded'
import { IS_MAC } from '../../../shared/platform'
import { acceleratorKeys, matchesShortcut } from '../../../shared/shortcuts'
import type { NoteFieldMode, Rect } from '../../../shared/types'
import { joinWords, type VoiceAction, type VoiceField } from '../../../shared/voice'
import { cn } from '../lib/cn'
import { Mic, Trash2 } from '../lib/icons'
import { Counter, IconButton, Keys } from '../lib/ui'

const ENTER_KEY = acceleratorKeys('Enter')
const SHIFT_ENTER_KEY = acceleratorKeys('Shift+Enter')
const ESCAPE_KEY = acceleratorKeys('Escape')
/**
 * Keys have names here ("Shift Enter"), not a Mac's symbols, and don't fit on one line with the
 * trash button: a hint there's no room for goes, in one piece, under the others.
 */
const NAMED_KEYS = !IS_MAC
/** The keys while a comment is said into the field: the words go, or are thrown away. */
const VOICE_HINTS = [
  { keys: ENTER_KEY, what: 'Send' },
  { keys: ESCAPE_KEY, what: 'Close' },
]

/** What the field says as `mode`: its name, its placeholder, its limit, the keys under it. */
export function noteFieldText(mode: NoteFieldMode, number: number) {
  const comment = mode === 'comment'
  const shiftEnter = comment ? 'New line' : mode === 'note' ? null : 'Add more'
  return {
    label: comment ? `Comment on selection ${number}` : `Note for selection ${number}`,
    placeholder: comment ? 'Add a comment…' : 'Add a note…',
    // A comment goes to the chat, whose box has no limit; a note keeps a note's.
    maxLength: comment ? undefined : MAX_PICK_NOTE_CHARS,
    hints: [
      { keys: ENTER_KEY, what: comment || mode === 'feedback' ? 'Send' : 'Save' },
      ...(shiftEnter ? [{ keys: SHIFT_ENTER_KEY, what: shiftEnter }] : []),
      { keys: ESCAPE_KEY, what: 'Close' },
    ],
  }
}

/**
 * The field while Voice mode's comment is said into it (`voice`, main/voice.ts): `saying`,
 * the words as they're heard (`text`), not to be typed over; `held`, those words to fix. It
 * stays what its mode makes it: the words go where Return would send them typed there.
 */
export function voiceFieldView(voice: VoiceField | null, value: string) {
  const saying = voice?.state === 'listening' || voice?.state === 'sending'
  const held = voice?.state === 'held'
  const text =
    voice?.state === 'listening'
      ? joinWords(voice.settled, voice.guess)
      : voice?.state === 'sending'
        ? voice.text
        : value
  return { saying, held, text }
}

/**
 * The field has words in it: typed, heard, or held to fix. With none it lets the pointer
 * through to the page under it, so it never stops the next pick.
 */
export const fieldHasWords = (voice: VoiceField | null, value: string) =>
  voiceFieldView(voice, value).text.trim() !== ''

const EDIT_NAV_KEYS = new Set([
  'Delete',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
])

/**
 * A key pressed while Voice mode is listening or waiting to send that means the user is
 * typing to fix or write the comment instead: returns the text to start editing with, or null
 * for keys that stay Voice mode's (Enter, Escape, modifiers, shortcuts).
 */
export function voiceTypingEdit(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey'>,
  current: string,
): string | null {
  if (event.metaKey || event.ctrlKey || event.altKey) return null
  if (event.key === 'Backspace') return current.slice(0, -1)
  if (EDIT_NAV_KEYS.has(event.key)) return current
  if (event.key.length === 1) return current + event.key
  return null
}

/** Width and estimated height of the field, for keeping it in the view. */
const NOTE_POPOVER_WIDTH = 288
const NOTE_POPOVER_HEIGHT = 120
const NOTE_POPOVER_GAP = 10
const NOTE_POPOVER_EDGE = 8
/** Up to ~3 lines of text-small (16px line-height) plus vertical padding. */
const MAX_NOTE_INPUT_HEIGHT = 54

/**
 * The field beside a picked element or area, with the cursor in it. As a comment (`mode`),
 * Return sends it into the chat, ⇧↩ starts a new line and ⌘↩ sends it the other way; for an
 * outside agent, Return sends and ⇧↩ saves so picks can be batched; as a note, Return saves.
 * Return with nothing typed, or Esc, closes it and keeps the pick; the trash removes the pick.
 *
 * With no words in it (`fieldHasWords`) it lets the pointer through, as if it weren't there:
 * pointed at, it fades for the page under it, where a click picks what's there. With words it
 * takes the pointer, and a click places the caret. It keeps the keyboard either way.
 *
 * In Voice mode (`voice`, main/voice.ts) the words said into it show as they're heard, beside a
 * listening mark with the level, and can't be typed over; they go where Return would send them
 * typed. Return sends them at once, and a click in them holds them there to fix until it does.
 */
export function PickNoteField({
  number,
  rect,
  room,
  value,
  mode,
  voice = null,
  onChange,
  onSave,
  onSubmit,
  onComment,
  onVoice,
  onHoldType,
  onCancel,
  onRemove,
}: {
  number: number
  rect: Rect
  room: { width: number; height: number }
  value: string
  mode: NoteFieldMode
  /** Voice mode's comment said into the field, if one is */
  voice?: VoiceField | null
  onChange: (value: string) => void
  /** Keeps `value` as the pick's note and closes */
  onSave: (value: string) => void
  /** Saves and sends the picks to an outside agent */
  onSubmit: (value: string) => void
  /** Sends `value` into the chat; `other` is ⌘↩ */
  onComment: (value: string, other: boolean) => void
  /** While a comment is said into the field: Return (`send`), or a click in it (`hold`) */
  onVoice?: (action: VoiceAction) => void
  /** Typing, Backspace, or pasting while Voice mode is listening stops the mic and edits `nextText` */
  onHoldType?: (nextText: string) => void
  onCancel: () => void
  onRemove: () => void
}) {
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const { saying, held, text: shown } = voiceFieldView(voice, value)
  const wasSaying = useRef(saying)
  const through = !fieldHasWords(voice, value)
  const pointedAt = usePointerOver(boxRef)
  const comment = mode === 'comment'
  const canSubmit = mode === 'feedback' || mode === 'remote'
  const { label, placeholder, maxLength, hints } = noteFieldText(mode, number)

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus()
    const end = el.value.length
    el.setSelectionRange(end, end)
  }, [])

  // Once Voice mode hands the field over to typing (click to hold, or starting to type), put
  // the cursor at the end of what's there.
  useEffect(() => {
    const prev = wasSaying.current
    wasSaying.current = saying
    const el = inputRef.current
    if (!el || (!held && !(prev && !saying))) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [held, saying])

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure textarea height whenever the note text changes.
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MAX_NOTE_INPUT_HEIGHT)}px`
    // Words still coming: the newest stay in sight.
    if (saying) el.scrollTop = el.scrollHeight
  }, [shown])

  const stop = (event: ReactPointerEvent) => event.stopPropagation()

  return (
    <div
      ref={boxRef}
      role="dialog"
      aria-label={label}
      data-pick-note-popover=""
      data-pick-note-mode={mode}
      onPointerDown={stop}
      onPointerMove={stop}
      onPointerUp={stop}
      onWheel={(event) => event.stopPropagation()}
      className={cn(
        'absolute z-10 flex w-72 cursor-default flex-col gap-1.5 rounded-lg border border-line bg-overlay p-2 text-small text-fg shadow-popover transition-opacity motion-safe:animate-place-in motion-reduce:animate-row-fade motion-reduce:transition-none',
        through ? 'pointer-events-none' : 'pointer-events-auto',
        // Pointed at with nothing in it, the page shows through.
        through && pointedAt && 'opacity-15',
      )}
      style={notePopoverPlace(rect, room)}
    >
      <div className="flex items-start gap-2">
        <Counter className="mt-0.5">{number}</Counter>
        <textarea
          ref={inputRef}
          data-pick-note-input=""
          dir="auto"
          rows={1}
          readOnly={saying}
          maxLength={saying ? undefined : maxLength}
          placeholder={saying ? 'Listening… or type' : placeholder}
          aria-label={label}
          value={shown}
          onChange={(event) => onChange(event.target.value)}
          onPointerDown={saying ? () => onVoice?.('hold') : undefined}
          onPaste={
            saying && onHoldType
              ? (event) => {
                  const pasted = event.clipboardData.getData('text')
                  if (!pasted) return
                  event.preventDefault()
                  onHoldType(shown + pasted)
                }
              : undefined
          }
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              onCancel()
              return
            }
            if (saying) {
              if (event.key === 'Enter') {
                event.preventDefault()
                event.stopPropagation()
                onVoice?.('send')
                return
              }
              if (onHoldType) {
                const edited = voiceTypingEdit(event.nativeEvent, shown)
                if (edited !== null) {
                  event.preventDefault()
                  event.stopPropagation()
                  onHoldType(edited)
                }
              }
              return
            }
            if (event.key !== 'Enter') return
            // ⇧↩ starts a new line, where it adds nothing more.
            if (event.shiftKey && !canSubmit) return
            event.preventDefault()
            event.stopPropagation()
            if (comment) onComment(value, matchesShortcut(event, 'sendOther'))
            else if (event.shiftKey || !canSubmit) onSave(value)
            else onSubmit(value)
          }}
          className="min-w-0 flex-1 resize-none overflow-y-auto bg-transparent text-small leading-4 text-fg outline-none placeholder:text-subtle"
        />
      </div>
      {voice?.state === 'note' && (
        <p role="status" data-pick-voice="note" className="text-caption text-pretty text-subtle">
          {voice.message}
        </p>
      )}
      <div className="flex items-center justify-between gap-1.5 border-t-hairline border-line pt-1.5">
        <span
          className={cn(
            'flex items-center gap-1.5 whitespace-nowrap text-caption text-subtle select-none',
            NAMED_KEYS && 'min-w-0 flex-wrap gap-y-1',
          )}
        >
          {voice?.state === 'listening' && (
            <span
              role="status"
              data-pick-voice="listening"
              className="inline-flex items-center gap-1"
            >
              <VoiceMark level={voice.level} />
              Listening
            </span>
          )}
          {voice?.state === 'sending' && (
            <span role="status" data-pick-voice="sending">
              Sending…
            </span>
          )}
          {(saying ? VOICE_HINTS : hints).map(({ keys, what }) => (
            <span key={what} className="inline-flex items-center gap-1">
              <Keys keys={keys} /> {what}
            </span>
          ))}
        </span>
        {mode === 'remote' && (
          <span
            className={cn(
              'truncate text-caption text-subtle select-none',
              NAMED_KEYS && 'shrink-0',
            )}
            title="No outside agent is actively listening — saved for your agent to read via gui_selection"
          >
            For agent
          </span>
        )}
        <IconButton
          icon={Trash2}
          size="xs"
          label={`Remove selection ${number}`}
          title="Remove pick"
          onClick={onRemove}
        />
      </div>
    </div>
  )
}

/** The microphone, on: its ring is as strong as what it hears is loud (`level`, 0 to 1). */
function VoiceMark({ level }: { level: number }) {
  return (
    <span
      aria-hidden="true"
      className="relative inline-flex size-4 items-center justify-center text-accent"
    >
      <span
        className="absolute inset-0 rounded-full bg-accent-soft transition-opacity duration-100"
        style={{ opacity: 0.25 + level * 0.75 }}
      />
      <Mic className="relative size-3" />
    </span>
  )
}

/**
 * The pointer is over `ref`'s box. Watched on the window, first, so it's known while the box
 * lets the pointer through and while what's in it keeps the pointer's moves to itself.
 */
function usePointerOver(ref: RefObject<HTMLElement | null>) {
  const [over, setOver] = useState(false)
  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const box = ref.current?.getBoundingClientRect()
      setOver(
        !!box &&
          event.clientX >= box.left &&
          event.clientX <= box.right &&
          event.clientY >= box.top &&
          event.clientY <= box.bottom,
      )
    }
    // Off the view altogether.
    const onOut = (event: PointerEvent) => {
      if (event.relatedTarget === null) setOver(false)
    }
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerout', onOut, true)
    return () => {
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerout', onOut, true)
    }
  }, [ref])
  return over
}

/** Places the field beside `rect` (right → below → above → left), clamped to `room`. */
function notePopoverPlace(rect: Rect, room: { width: number; height: number }) {
  const maxLeft = Math.max(NOTE_POPOVER_EDGE, room.width - NOTE_POPOVER_WIDTH - NOTE_POPOVER_EDGE)
  const maxTop = Math.max(NOTE_POPOVER_EDGE, room.height - NOTE_POPOVER_HEIGHT - NOTE_POPOVER_EDGE)
  const clampX = (x: number) => Math.min(Math.max(NOTE_POPOVER_EDGE, x), maxLeft)
  const clampY = (y: number) => Math.min(Math.max(NOTE_POPOVER_EDGE, y), maxTop)

  const right = rect.x + rect.width + NOTE_POPOVER_GAP
  if (right + NOTE_POPOVER_WIDTH + NOTE_POPOVER_EDGE <= room.width) {
    return { left: right, top: clampY(rect.y), transformOrigin: '0 12px' }
  }
  const below = rect.y + rect.height + NOTE_POPOVER_GAP
  if (below + NOTE_POPOVER_HEIGHT + NOTE_POPOVER_EDGE <= room.height) {
    return { left: clampX(rect.x), top: below, transformOrigin: '16px 0' }
  }
  const above = rect.y - NOTE_POPOVER_HEIGHT - NOTE_POPOVER_GAP
  if (above >= NOTE_POPOVER_EDGE) {
    return { left: clampX(rect.x), top: above, transformOrigin: '16px 100%' }
  }
  const left = rect.x - NOTE_POPOVER_WIDTH - NOTE_POPOVER_GAP
  if (left >= NOTE_POPOVER_EDGE) {
    return { left, top: clampY(rect.y), transformOrigin: '100% 12px' }
  }
  return {
    left: clampX(rect.x + NOTE_POPOVER_GAP),
    top: clampY(rect.y + NOTE_POPOVER_GAP),
    transformOrigin: '0 0',
  }
}
