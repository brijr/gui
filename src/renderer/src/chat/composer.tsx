import {
  type DragEvent,
  type FormEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useRef,
  useState,
} from 'react'
import { MAX_FEEDBACK_MESSAGE } from '../../../shared/bounded'
import { withFileNames } from '../../../shared/file-links'
import { turnName } from '../../../shared/reply-text'
import { matchesShortcut, shortcutText } from '../../../shared/shortcuts'
import type { ChatMeta, Problem, VariationAction, VariationsShown } from '../../../shared/types'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { TechnicalDetails, useReveal } from '../lib/disclosure'
import {
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  type IconComponent,
  Info,
  MousePointer2,
  Paperclip,
  Reply,
  Square,
  SquareTerminal,
  TriangleAlert,
  X,
} from '../lib/icons'
import { motionMs, usePresence } from '../lib/motion'
import { Card, Thumbnail } from '../lib/surface'
import {
  Button,
  HIT_AREA,
  IconButton,
  Kbd,
  Spinner,
  TextButton,
  TIGHT_HIT_AREA,
  withCode,
} from '../lib/ui'
import { AgentSetup, shouldShowAgentSetup } from './agent-setup'
import { ComposerSettled, useArrive, useArrives } from './arrive'
import { AutoToggle } from './auto-toggle'
import { useCommandMenu } from './command-menu'
import { caretOffset, draftText, inTextOrder, serializeDraft } from './draft'
import { sentAsset, transferredFiles } from './images'
import { useLateStop } from './late-stop'
import { ModelButton } from './model-picker'
import { NewChatQuestion } from './new-chat-question'
import { PromptEditor, type PromptEditorHandle } from './prompt-editor'
import { QueuedMessages } from './queue'
import { RecordingClip } from './recording-clip'
import { onceDoubleClicked } from './second-press'
import {
  attachFiles,
  dismissProblems,
  draftHasWords,
  FEEDBACK_SENT,
  flushUnsent,
  focusComposer,
  noteSend,
  removeAttachments,
  removeRecordings,
  replaceDraftText,
  sendFeedback,
  setFollowUp,
  setNotice,
  settleSend,
  useChat,
} from './store'
import { NOTE_INSET } from './turn-view'
import { variationsKey } from './variations-keys'

const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files')

export function useImageDrop(canvas: boolean) {
  const [dropping, setDropping] = useState(false)
  const accept = (event: DragEvent<HTMLElement>) => {
    if (!hasFiles(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    setDropping(true)
  }
  const handlers = {
    // What it comes onto (the cover too, as that appears) is asked once as it enters. With the
    // pointer still, the Mac and Linux don't ask again: without a yes here, the files are lost.
    onDragEnter: accept,
    onDragOver: accept,
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      const next = event.relatedTarget
      if (next instanceof Node && event.currentTarget.contains(next)) return
      setDropping(false)
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      if (!hasFiles(event)) return
      event.preventDefault()
      setDropping(false)
      const { files, folders } = transferredFiles(event.dataTransfer)
      void attachFiles(files, canvas, folders)
    },
  }
  return { dropping, handlers }
}

/** Files dragged over the chat (`dropping`): that they can be dropped anywhere on it. */
export function ImageDropOverlay({ dropping }: { dropping: boolean }) {
  const present = usePresence(dropping, motionMs('--motion-exit'))
  if (!present) return null
  return (
    <div
      aria-hidden="true"
      style={{ background: 'linear-gradient(var(--fill), var(--fill)), var(--raised)' }}
      className={cn(
        'pointer-events-none absolute inset-2 z-chrome flex items-center gap-2 rounded-lg border border-dashed border-muted px-3 text-small font-medium text-muted transition-opacity starting:opacity-0',
        !dropping && 'opacity-0 duration-(--motion-exit)',
      )}
    >
      <Paperclip className="size-3.5 shrink-0" aria-hidden="true" />
      Drop files to attach
    </div>
  )
}

interface ComposerProps {
  meta: ChatMeta
  running: boolean
  /** The form, for the floating panel to measure */
  formRef?: Ref<HTMLFormElement>
  /**
   * Its tallest, in px, with the rest scrolling; otherwise three fifths of the panel, or before
   * the first message what the header leaves
   */
  maxHeight?: number
  /**
   * While it's alone with a conversation to show: a quiet control in the message box's top
   * corner, in line with Send, that grows the panel to show it.
   */
  onShowConversation?: () => void
  /**
   * It's alone in a top corner, so it grows down: a terminal's line, which comes by itself, goes
   * under the message box rather than push down what's being typed.
   */
  fromTop?: boolean
  /**
   * Floating, the room around the message box (its padding and the gaps between its lines)
   * drags the panel, as the header does: all there is to hold while it's the box alone.
   */
  onGrab?: (event: PointerEvent<HTMLFormElement>) => void
}

export function Composer({
  meta,
  running,
  formRef,
  maxHeight,
  onShowConversation,
  fromTop,
  onGrab,
}: ComposerProps) {
  // The draft lives in the store: docking and floating remount this component.
  const draft = useChat((s) => s.draft)
  const text = draftText(draft.doc)
  const firstMessage = useChat((s) => s.turnIds.length === 0)
  const attachments = useChat((s) => s.attachments)
  const recordings = useChat((s) => s.recordings)
  // A turn that's gone (a new session) or undone has nothing to follow up on.
  const followUp = useChat((s) => {
    const turn = s.turnsById[s.followUp ?? '']
    return turn && !turn.reverted ? turn : null
  })
  const dismissed = useChat((s) => s.dismissedProblems)
  const unseenProblem = meta.problems.some((problem) => !dismissed.includes(problem.id))
  const input = useRef<PromptEditorHandle>(null)
  const picker = useRef<HTMLInputElement>(null)
  // What's above the box when it mounts (docking and floating remount it) was
  // already showing: only what comes after rises in.
  const [settled, setSettled] = useState(false)
  useEffect(() => setSettled(true), [])
  const settingUp = shouldShowAgentSetup(meta)
  const setupArrives = useReveal(settingUp)
  const pending = useChat((s) => s.pendingImages)
  /** Why a file wasn't attached; quiet and short-lived. In the store, as main can set it too. */
  const notice = useChat((s) => s.notice)

  useEffect(() => gui.onChatFocus(() => input.current?.focus()), [])
  // The page has the keyboard and nothing in it does (it loaded again after it froze).
  useEffect(() => {
    if (document.hasFocus() && document.activeElement === document.body)
      input.current?.focus({ preventScroll: true })
  }, [])
  const previousRecordings = useRef(recordings.length)
  useEffect(() => {
    if (recordings.length > previousRecordings.current)
      input.current?.focus({ preventScroll: true })
    previousRecordings.current = recordings.length
  }, [recordings.length])
  // Asking to follow up on a turn means writing about it next.
  const followUpId = followUp?.id ?? null
  useEffect(() => {
    if (followUpId) input.current?.focus({ preventScroll: true })
  }, [followUpId])

  // A narrated clip goes out with what was said, once it's transcribed (a second or two).
  const transcribing = recordings.some((clip) => clip.narration?.status === 'transcribing')
  const canSend =
    (draftHasWords(draft) || attachments.length > 0 || recordings.length > 0) &&
    pending === 0 &&
    !transcribing
  /** Why Send is off, for its tooltip. */
  const cantSend =
    pending > 0
      ? 'Wait for images to finish attaching'
      : transcribing
        ? 'Wait for the narration to be transcribed'
        : 'Write a message first'

  // While the agent works, Enter queues the message or steers its reply, as Settings says,
  // and ⌘↩ does the other. Steering needs a reply that can take it (`canSteer`): without
  // one, both queue.
  const steers = (other: boolean) =>
    running && meta.canSteer && (meta.whileWorking === 'steer') !== other
  const steering = steers(false)
  const otherKeys = shortcutText('sendOther')
  // Between a reply and the queued message that goes next, it's still at work: what says so
  // stays rather than blink.
  const working = running || (meta.queue.length > 0 && !meta.queuePaused)
  const stop = useRef<HTMLSpanElement>(null)
  const lateStop = useLateStop(stop, working, firstMessage)

  /** A send awaiting main; main queues while busy, so a repeat Enter would queue it twice. */
  const sending = useRef(false)

  // While the agent works, this steers its reply (`steer`, when main can) or queues the
  // message (meta.queue) instead of starting a turn.
  const submit = async (event?: FormEvent, steer = false) => {
    event?.preventDefault()
    if (!canSend || sending.current) return
    // Sent with the button, which turns off once the box is empty: the next message starts here.
    if (event) input.current?.focus({ preventScroll: true })
    // Pieces are numbered in the order the message names them, and the images go in that order
    // (main has the picks in it already: they follow their markers).
    const { text: message, order } = serializeDraft(draft.doc)
    // Main has the box as it's sent, so it knows what's no longer unsent once it takes it.
    flushUnsent()
    const sent = inTextOrder(attachments, order.image)
    const clips = recordings.map((clip) => clip.id)
    sending.current = true
    const images = await Promise.all(
      sent.map(async ({ name, mimeType, data, thumbnail, asset }) => {
        // A copy that can't be read still sends the message, without it.
        const copy = asset ? await sentAsset(asset).catch(() => null) : null
        return { name, mimeType, data, thumbnail, ...(copy ? { asset: copy } : {}) }
      }),
    )
    const about = followUp?.id ?? null
    // Its turn (or queued message) rises out of the composer when main reports it.
    noteSend(
      message,
      sent.map((image) => image.id),
      order.pick,
      clips,
      about,
    )
    try {
      // Keep the draft unless main took it (started the turn or queued it). Only what went
      // out clears: an image attached while sending stays for the next message.
      const accepted = await gui.send(message, images, clips, about, steer)
      settleSend(
        accepted,
        message,
        sent.map((image) => image.id),
        clips,
        about,
      )
      setNotice(accepted ? null : 'Gui couldn’t send that message. Try again.')
    } finally {
      sending.current = false
    }
  }

  // A terminal waits for what's picked. Enter and the usual Send still go to Gui.
  const feedback =
    meta.feedbackRequest !== undefined && meta.selection.length ? serializeDraft(draft.doc) : null
  /** What that route can't carry: it takes picks and a message only. */
  const terminalCantTake =
    attachments.length || pending || feedback?.order.image.length
      ? 'pictures'
      : recordings.length
        ? 'recordings'
        : feedback?.order.file.length
          ? 'files'
          : followUp
            ? 'follow-ups'
            : null
  /** Why Send to terminal is off, in the words after its name */
  const terminalOff =
    meta.feedbackRequest === null
      ? 'is off while several are waiting'
      : terminalCantTake
        ? `can’t take ${terminalCantTake}`
        : feedback && feedback.text.length > MAX_FEEDBACK_MESSAGE
          ? `takes up to ${MAX_FEEDBACK_MESSAGE} characters`
          : null
  const sendToTerminal = async () => {
    if (!meta.feedbackRequest || sending.current) return
    sending.current = true
    // The line goes once it's sent, and would take the keyboard with it.
    input.current?.focus({ preventScroll: true })
    try {
      const sent = await sendFeedback(meta.feedbackRequest, draft)
      setNotice(sent ? FEEDBACK_SENT : 'Couldn’t reach the terminal. Your message is still here.')
    } catch {
      setNotice('Couldn’t confirm delivery. Check your terminal before sending again.')
    } finally {
      sending.current = false
    }
  }

  const commands = useCommandMenu({
    text,
    caret: caretOffset(draft),
    commands: meta.commands,
    setText: replaceDraftText,
    send: () => void submit(undefined, steers(false)),
  })

  const onKeyDown = (event: KeyboardEvent) => {
    // Held down, Return already did what it was pressed for: chose a command, or pressed the
    // button that gave the box the keyboard. Only a press of its own sends.
    const enter = event.key === 'Enter' && !event.shiftKey && !event.isComposing
    if (enter && event.repeat) return true
    if (commands.onKeyDown(event)) return true
    if (enter) {
      event.preventDefault()
      // ⌘↩ while a permission card waits is Allow: the menu, or the chat panel, takes it first.
      void submit(undefined, steers(matchesShortcut(event, 'sendOther')))
      return true
    }
    // Esc while picking ends picking, as it does over the page; then, pressed again, it clears
    // the picks, and their markers with them. Held down, it's still the press that ended picking.
    if (event.key === 'Escape' && !event.isComposing) {
      if (meta.selecting) {
        gui.stopSelecting()
        return true
      }
      if (meta.selection.length > 0 && !event.repeat) gui.clearSelection()
    }
    return false
  }

  const onPaste = (event: ClipboardEvent) => {
    const { files, folders } = transferredFiles(event.clipboardData)
    if (files.length === 0) return false
    void attachFiles(files, meta.canvas, folders)
    // Copied files come with their names as text, or their paths.
    const names = new Set(files.flatMap((file) => [file.name, gui.filePathOf(file)]))
    const lines = (event.clipboardData?.getData('text/plain') ?? '').split(/[\r\n]+/)
    if (!lines.every((line) => !line.trim() || names.has(line.trim()))) return false
    event.preventDefault()
    return true
  }

  // Room at the message box's top right for Show conversation, so nothing runs under it.
  const cornered = onShowConversation ? 'pr-8' : undefined
  const images = attachments.length + pending > 0
  const clips = recordings.length > 0
  return (
    <ComposerSettled value={settled}>
      <form
        ref={formRef}
        onSubmit={(event) => void submit(event, steers(false))}
        onPointerDown={(event) => event.target === event.currentTarget && onGrab?.(event)}
        style={maxHeight ? { maxHeight } : undefined}
        // No line above it: the transcript fades out at its bottom edge instead (scroll-fade).
        className={cn(
          // guard-ok scrolls-its-hidden-words: the setup card's are first in it, so never below its end
          'flex min-h-0 shrink-0 flex-col gap-2 overflow-y-auto p-2',
          !maxHeight && (firstMessage ? 'shrink' : 'max-h-3/5'),
          onGrab && 'cursor-grab active:cursor-grabbing *:cursor-auto',
        )}
      >
        {/* Setting the agent up is the next step; it stands in for an error saying it isn't */}
        <AgentSetup meta={meta} className={settingUp ? setupArrives : 'sr-only'} />
        {!settingUp && <AgentStatus meta={meta} />}
        {unseenProblem && <ProblemsLine meta={meta} running={running} />}
        {/* Not beside the setup card: together they pushed Send out of a floating chat. */}
        {firstMessage &&
          !settingUp &&
          meta.canSelect &&
          meta.selection.length === 0 &&
          !unseenProblem && (
            <Line tone="info" icon={MousePointer2}>
              Point something out in{' '}
              <TextButton onClick={() => gui.toggleSelect()}>Design mode</TextButton>{' '}
              <Kbd>{shortcutText('selectElement')}</Kbd>, or just ask.
            </Line>
          )}
        <QueuedMessages meta={meta} running={running} />
        {feedback && (
          <div className={cn(fromTop && 'order-last')}>
            <Line tone="info" icon={SquareTerminal}>
              {terminalOff ? (
                `Send to terminal ${terminalOff}.`
              ) : (
                <>
                  <TextButton
                    key={meta.feedbackRequest}
                    disabled={!feedback.text}
                    onClick={() => void sendToTerminal()}
                  >
                    Send to terminal
                  </TextButton>{' '}
                  Replies appear there.
                </>
              )}
            </Line>
          </div>
        )}
        {meta.unsaved && (
          <div className={cn(fromTop && 'order-last')}>
            <Line tone="error" role="status">
              {meta.unsaved}
            </Line>
          </div>
        )}
        {meta.selectionError && (
          <Line tone="error" role="alert">
            {meta.selectionError}
          </Line>
        )}
        {followUp && (
          <FollowUpCard
            number={followUp.index + 1}
            prompt={withFileNames(turnName(followUp))}
            onRemove={() => {
              setFollowUp(null)
              input.current?.focus({ preventScroll: true })
            }}
          />
        )}
        {/* Empty, it takes back the gap it would add above the message box. */}
        <div role="status" className="empty:-mt-2">
          {notice && <Line tone="info">{notice}</Line>}
        </div>
        {meta.variations && (
          <VariationsRow
            shown={meta.variations}
            onDone={() => input.current?.focus({ preventScroll: true })}
          />
        )}
        {commands.element}
        {/* A soft fill that reads as a field without an outline; with the caret in it, a quiet
          hairline comes in. It takes a card's radius, as the cards stacked on it and the
          bubbles above it do. Popovers from the controls in it open off its edge
          (data-popover-anchor), not over it. */}
        <div
          data-popover-anchor=""
          className={cn(
            'relative flex flex-col rounded-lg border-hairline border-transparent bg-fill transition-colors focus-within:border-line-strong',
            // Short of room once the waiting messages have given theirs (queue.tsx), a long text
            // scrolls in less, down to one line, and then a note does: Send and Stop stay in sight.
            // With pictures or clips, a row of each does too.
            images && clips ? 'min-h-49.75' : images || clips ? 'min-h-33.75' : 'min-h-17.75',
          )}
        >
          {onShowConversation && (
            // Centered on the same line as Send below it, level with the first line of text.
            <IconButton
              size="sm"
              label="Show conversation"
              icon={ChevronUp}
              onClick={onShowConversation}
              className={cn(HIT_AREA, 'absolute top-0.75 right-2 z-sticky')}
            />
          )}
          {images && (
            <ul
              aria-label="Attached images"
              className={cn(
                'relative flex min-h-16 flex-wrap gap-2 overflow-x-hidden overflow-y-auto scrollbar-slim px-2 pt-2',
                cornered,
              )}
            >
              {attachments.map((image) => (
                <li key={image.id} className={PLACE}>
                  <Thumbnail
                    src={image.thumbnail}
                    alt={image.name}
                    title={image.name}
                    onRemove={() => {
                      removeAttachments([image.id])
                      input.current?.focus({ preventScroll: true })
                    }}
                    removeLabel={`Remove ${image.name}`}
                  />
                </li>
              ))}
              {pending > 0 && (
                <li>
                  <Thumbnail>
                    <Spinner />
                    <span className="sr-only">Preparing image</span>
                  </Thumbnail>
                </li>
              )}
            </ul>
          )}
          {clips && (
            <fieldset
              aria-label="Attached recordings"
              // A slim scrollbar, so the clips sit 8px in on both sides as the images do;
              // clear of Show conversation as they are (cornered).
              className={cn(
                'flex max-h-36 min-h-16 flex-col gap-2 overflow-y-auto scrollbar-slim pt-2 pl-2 scroll-stable-2',
                onShowConversation && 'scroll-stable-8',
              )}
            >
              {recordings.map((clip) => (
                <RecordingClip
                  key={clip.id}
                  clip={clip}
                  compact
                  onPreviewClose={() => input.current?.focus({ preventScroll: true })}
                  onRemove={() => {
                    removeRecordings([clip.id], true)
                    input.current?.focus({ preventScroll: true })
                  }}
                />
              ))}
            </fieldset>
          )}
          <PromptEditor
            ref={input}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            attributes={{
              // Empty, ⌘Z here undoes the agent's last change instead of typing.
              'data-undo-passthrough': '',
              // ⌘L hides the chat from here (main checks for it).
              'data-composer': '',
              'aria-label': `Message ${meta.agentName}`,
              ...commands.inputAttributes,
            }}
            placeholder={
              working
                ? steering
                  ? 'Steer the agent…'
                  : 'Queue a message…'
                : meta.selection.length > 0 || attachments.length > 0 || recordings.length > 0
                  ? 'Describe the change…'
                  : `Ask ${meta.agentName}…`
            }
            className={cn(
              'block max-h-40 min-h-8.5 w-full shrink-[1000] overflow-y-auto bg-transparent pt-1.5 pb-1 pl-2.5 scroll-stable-2.5 text-fg',
              // Clear of Show conversation only where it sits: on the first line.
              onShowConversation && !images && !clips && 'scroll-stable-10',
            )}
          />
          {/* Said in full once, before the first message with Auto on; then the Auto control's
            tooltip says it. */}
          {firstMessage && meta.autoApprove && !meta.ownPermissions && !meta.autoNoteSeen && (
            <p className="overflow-y-auto scrollbar-slim px-2.5 pb-2 text-caption text-muted">
              Auto is on: your agent edits files, runs commands and reads anywhere without asking.
              It still asks you its own questions. Turn Auto off to review its requests.
            </p>
          )}
          {/* Said once per chat, until the next message: the agent can't use Gui's own tools,
            or didn't connect to them (tool-reach.ts). */}
          {meta.toolNotice && (
            <p
              data-tool-notice=""
              className="overflow-y-auto scrollbar-slim px-2.5 pb-2 text-caption text-muted"
            >
              {withCode(meta.toolNotice)}
            </p>
          )}
          {/* A container: in a narrow panel, Auto and the model button get more compact. */}
          <div className="@container flex items-center gap-1 px-2 pb-2">
            <IconButton
              className={HIT_AREA}
              label="Attach files"
              icon={Paperclip}
              onClick={() => picker.current?.click()}
            />
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                const files = [...(event.target.files ?? [])]
                // Cleared so choosing the same file again still fires a change.
                event.target.value = ''
                void attachFiles(files, meta.canvas)
              }}
            />
            <AutoToggle meta={meta} />
            <span className="ml-auto" />
            <ModelButton meta={meta} />
            <NewChatQuestion meta={meta} />
            {/* While the agent works, a draft can still go out: it joins the queue, or the
                reply under way (Settings, ⌘↩ for the other). */}
            <IconButton
              type="submit"
              // Over Stop, while they pass (StopButton).
              className={cn(HIT_AREA, 'z-1')}
              variant="primary"
              label={working ? (steering ? 'Steer message' : 'Queue message') : 'Send'}
              shortcut="send"
              title={
                !canSend
                  ? cantSend
                  : running && meta.canSteer
                    ? steering
                      ? `Steer · ${otherKeys} to queue`
                      : `Queue · ${otherKeys} to send now`
                    : undefined
              }
              icon={ArrowUp}
              disabled={!canSend}
              {...lateStop}
            />
            <StopButton
              ref={stop}
              working={working}
              onStop={() => {
                // Stop goes once the agent has stopped: the keyboard stays in the message box.
                input.current?.focus({ preventScroll: true })
                gui.cancel()
              }}
            />
          </div>
        </div>
      </form>
    </ComposerSettled>
  )
}

/**
 * Stop, at the end while the agent works. It fades where it stands: in once Send has glided
 * off it, out as Send comes back over it. Every reply starts and ends with this, so nothing
 * jumps under the pointer.
 */
function StopButton({
  working,
  ...props
}: {
  ref: Ref<HTMLSpanElement>
  working: boolean
  onStop: () => void
}) {
  const present = usePresence(working, motionMs('--motion-panel'))
  return present && <Stop leaving={!working} {...props} />
}

function Stop({
  ref,
  leaving,
  onStop,
}: {
  /** Around the button, as large as it */
  ref: Ref<HTMLSpanElement>
  leaving: boolean
  onStop: () => void
}) {
  const arrives = useArrives()
  return (
    // Out, its margin takes back the room it adds (28px and the gap), and that's what moves
    // Send and the model: real layout, in one row of a few controls.
    <span
      inert={leaving}
      className={cn(
        'shrink-0 ease-spring motion-safe:transition-[margin-left] motion-reduce:transition-none',
        leaving ? '-ml-8 duration-(--motion-panel)' : 'duration-(--motion-spring)',
        arrives && 'starting:-ml-8',
      )}
    >
      <span
        ref={ref}
        className={cn(
          'block transition-opacity',
          leaving
            ? 'opacity-0 duration-(--motion-exit)'
            : 'duration-(--motion-fade) motion-safe:delay-100',
          arrives && 'starting:opacity-0',
        )}
      >
        <IconButton
          variant="secondary"
          className={HIT_AREA}
          label="Stop"
          shortcut="stop"
          icon={Square}
          filled
          {...onceDoubleClicked(onStop)}
        />
      </span>
    </span>
  )
}

/** Where the errors are: the preview's console, the dev server's output, or both. */
function problemsTitle(problems: Problem[]) {
  const errors = problems.length === 1 ? '1 error' : `${problems.length} errors`
  const fromServer = problems.filter((problem) => problem.source === 'server').length
  if (fromServer === 0) return `${errors} in the preview`
  if (fromServer === problems.length) return `${errors} from the dev server`
  return `${errors} in the preview and dev server`
}

/** An image placed among the attachments settles in from slightly smaller. */
const PLACE = 'motion-safe:animate-place-in motion-reduce:animate-row-fade'

/**
 * The app's current errors, quietly: a line over the message box with Fix (the agent gets
 * them all) and an X that hides it until a new error. The latest error is in its tooltip.
 */
function ProblemsLine({ meta, running }: { meta: ChatMeta; running: boolean }) {
  const latest = meta.problems.at(-1)
  return (
    <Line
      tone="error"
      actions={
        <>
          <Button
            size="sm"
            disabled={running}
            title={running ? 'Wait for the agent to finish' : 'Ask the agent to fix these errors'}
            onClick={() => void gui.fixProblems()}
          >
            Fix with {meta.agentName}
          </Button>
          <IconButton
            size="sm"
            className={TIGHT_HIT_AREA}
            label="Dismiss errors"
            title="Dismiss"
            icon={X}
            onClick={() => {
              // The line goes: the keyboard moves on to the message box.
              focusComposer()
              dismissProblems(meta.problems.map((problem) => problem.id))
            }}
          />
        </>
      }
    >
      <span className="text-fg" title={latest?.message}>
        {problemsTitle(meta.problems)}
      </span>
    </Line>
  )
}

/** The earlier turn the next message follows up on, until it's sent or removed. */
function FollowUpCard({
  number,
  prompt,
  onRemove,
}: {
  number: number
  prompt: string
  onRemove: () => void
}) {
  const arrive = useArrive()
  return (
    <Card tone="inset" padding="compact" className={cn(arrive, 'flex items-center gap-2')}>
      <Reply className="size-3.5 shrink-0 text-subtle" aria-hidden="true" />
      <p className="min-w-0 flex-1 truncate text-small" title={prompt}>
        <span className="text-muted">Following up on </span>
        {prompt}
      </p>
      <IconButton
        size="sm"
        className={TIGHT_HIT_AREA}
        label={`Stop following up on message ${number}`}
        title="Remove"
        icon={X}
        onClick={onRemove}
      />
    </Card>
  )
}

/**
 * The versions the agent showed in the preview to choose from (preview_variations,
 * docs/variations.md), right above the message box while the set is up: ‹ › flip them in the
 * page, as do ← and → while the row has the keyboard (in the page they stay the page's). Use
 * this asks the agent to keep the one showing; × or Esc closes the row and changes nothing
 * else. Either way the keyboard goes back to the message box (`onDone`).
 */
function VariationsRow({ shown, onDone }: { shown: VariationsShown; onDone: () => void }) {
  const arrive = useArrive()
  const act = (action: VariationAction) => {
    gui.variations(action)
    if (action === 'use' || action === 'close') onDone()
  }
  return (
    <div className={cn(arrive, 'flex flex-col gap-1')}>
      <Card
        tone="inset"
        padding="none"
        role="group"
        aria-label="Versions"
        aria-keyshortcuts="ArrowLeft ArrowRight Escape"
        data-variations=""
        // A click on the name gives the row the keyboard, for ← → and Esc.
        tabIndex={-1}
        onKeyDown={(event) => {
          const action = variationsKey(event.nativeEvent)
          if (!action) return
          event.preventDefault()
          event.stopPropagation()
          act(action)
        }}
        className="flex items-center gap-1 p-1 outline-none"
      >
        <span className="flex shrink-0 items-center gap-0.5">
          <IconButton
            size="sm"
            className={TIGHT_HIT_AREA}
            icon={ChevronLeft}
            label="Previous version"
            title="Previous version (←)"
            onClick={() => act('previous')}
          />
          <IconButton
            size="sm"
            className={TIGHT_HIT_AREA}
            icon={ChevronRight}
            label="Next version"
            title="Next version (→)"
            onClick={() => act('next')}
          />
        </span>
        <span
          data-variation-label=""
          aria-live="polite"
          title={shown.label}
          className="min-w-0 flex-1 truncate px-1 text-small tabular-nums"
        >
          {shown.label}
        </span>
        <Button size="sm" className="shrink-0" onClick={() => act('use')}>
          Use this
        </Button>
        <IconButton
          size="sm"
          className={TIGHT_HIT_AREA}
          icon={X}
          label="Close versions"
          title="Close (Esc)"
          onClick={() => act('close')}
        />
      </Card>
      {shown.error && (
        <Line tone="error" role="alert">
          {shown.error}
        </Line>
      )}
    </div>
  )
}

/** A line above the message box: an icon in a 14px slot, then small text. */
function Line({
  tone,
  role,
  icon: Icon,
  actions,
  children,
}: {
  tone: 'info' | 'error' | 'busy'
  /** status: read out politely as it changes; alert: an error, read out at once */
  role?: 'status' | 'alert'
  /** In place of the tone's own */
  icon?: IconComponent
  /** After the text, on the right: the line's own controls */
  actions?: ReactNode
  children: ReactNode
}) {
  const Tone = Icon ?? (tone === 'error' ? TriangleAlert : Info)
  const arrive = useArrive()
  return (
    <div
      role={role}
      className={cn(
        arrive,
        'flex items-start gap-1.5 px-1 text-small',
        tone === 'error' ? 'text-danger' : 'text-muted',
      )}
    >
      <span className="flex h-4 w-3.5 shrink-0 items-center justify-center">
        {tone === 'busy' ? <Spinner /> : <Tone className="size-3.5" aria-hidden="true" />}
      </span>
      <span className="min-w-0 flex-1 select-text break-words">{children}</span>
      {actions && <span className="-my-0.5 flex shrink-0 items-center gap-1">{actions}</span>}
    </div>
  )
}

function AgentStatus({ meta }: { meta: ChatMeta }) {
  if (meta.status === 'starting') return <Line tone="busy">Starting {meta.agentName}…</Line>
  if (meta.status === 'error' && meta.error) {
    return (
      <div className="flex flex-col gap-1">
        <Line tone="error" role="alert">
          {meta.error} <span className="text-muted">Send a message to retry.</span>
        </Line>
        {/* Under the line's text, as under a note's in the transcript */}
        {meta.errorDetail && (
          <div className="px-1">
            <TechnicalDetails text={meta.errorDetail} className={NOTE_INSET} />
          </div>
        )}
      </div>
    )
  }
  return null
}
