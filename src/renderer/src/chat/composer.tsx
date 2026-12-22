import {
  createContext,
  type DragEvent,
  type FormEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react'
import { MAX_IMAGES, MAX_PATH_ATTACHMENTS } from '../../../shared/bounded'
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
  TriangleAlert,
  X,
} from '../lib/icons'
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
import { AutoToggle } from './auto-toggle'
import { useCommandMenu } from './command-menu'
import { caretOffset, draftText, inTextOrder, replaceRangeWithPiece, serializeDraft } from './draft'
import { imageFiles, sentAsset } from './images'
import { InsertMenuButton } from './insert-menu'
import { useMentionMenu } from './mention-menu'
import { ModelButton } from './model-picker'
import { NewChatQuestion } from './new-chat-question'
import { AudioAttachmentCard, PathAttachmentChip } from './path-attachment'
import { PromptEditor, type PromptEditorHandle } from './prompt-editor'
import { QueuedMessages } from './queue'
import { RecordingClip } from './recording-clip'
import {
  applyDraft,
  attachFiles,
  attachPickedPaths,
  dismissProblems,
  draftHasWords,
  noteSend,
  openCommandSlash,
  openMentionAt,
  removeAttachments,
  removePathAttachments,
  removeRecordings,
  replaceDraftText,
  setFollowUp,
  setNotice,
  settleSend,
  useChat,
} from './store'
import { NOTE_INSET } from './turn-view'
import { variationsKey } from './variations-keys'

const NOTICE_MS = 5000

const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files')

export function useImageDrop(canvas: boolean) {
  const [dropping, setDropping] = useState(false)
  const handlers = {
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
      setDropping(true)
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      const next = event.relatedTarget
      if (next instanceof Node && event.currentTarget.contains(next)) return
      setDropping(false)
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      if (!hasFiles(event)) return
      event.preventDefault()
      setDropping(false)
      const directories = new Set<File>()
      const files: File[] = []
      const items = event.dataTransfer.items
      if (items && items.length > 0) {
        for (const item of items) {
          if (item.kind !== 'file') continue
          const file = item.getAsFile()
          if (!file) continue
          files.push(file)
          if (item.webkitGetAsEntry?.()?.isDirectory) directories.add(file)
        }
      } else {
        files.push(...event.dataTransfer.files)
      }
      void attachFiles(files, canvas, directories)
    },
  }
  return { dropping, handlers }
}

export function ImageDropOverlay() {
  return (
    <div
      aria-hidden="true"
      style={{ background: 'linear-gradient(var(--fill), var(--fill)), var(--raised)' }}
      className="pointer-events-none absolute inset-0 z-sticky flex items-center justify-center gap-2 rounded-lg border border-dashed border-muted text-small font-medium text-muted motion-safe:animate-fade-in"
    >
      <Paperclip className="size-3.5 shrink-0" aria-hidden="true" />
      Drop files to attach
    </div>
  )
}

interface ComposerProps {
  meta: ChatMeta
  running: boolean
  /** Files are currently dragged over the chat panel */
  dropping?: boolean
  /** The form, for the floating panel to measure */
  formRef?: Ref<HTMLFormElement>
  /** Its tallest, in px, with the rest scrolling; otherwise three fifths of the panel */
  maxHeight?: number
  /**
   * While it's alone with a conversation to show: a quiet control in the message box's top
   * corner, in line with Send, that grows the panel to show it.
   */
  onShowConversation?: () => void
  /**
   * Floating, the room around the message box (its padding and the gaps between its lines)
   * drags the panel, as the header does: all there is to hold while it's the box alone.
   */
  onGrab?: (event: PointerEvent<HTMLFormElement>) => void
}

export function Composer({
  meta,
  running,
  dropping = false,
  formRef,
  maxHeight,
  onShowConversation,
  onGrab,
}: ComposerProps) {
  // The draft lives in the store: docking and floating remount this component.
  const draft = useChat((s) => s.draft)
  const text = draftText(draft.doc)
  const firstMessage = useChat((s) => s.turnIds.length === 0)
  const attachments = useChat((s) => s.attachments)
  const pathAttachments = useChat((s) => s.pathAttachments)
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
  const setupArrives = useReveal(shouldShowAgentSetup(meta))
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
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), NOTICE_MS)
    return () => clearTimeout(timer)
  }, [notice])

  // A narrated clip goes out with what was said, once it's transcribed (a second or two).
  const transcribing = recordings.some((clip) => clip.narration?.status === 'transcribing')
  const canSend =
    (draftHasWords(draft) ||
      attachments.length > 0 ||
      recordings.length > 0 ||
      pathAttachments.length > 0) &&
    pending === 0 &&
    !transcribing
  /** Why Send is off, for its tooltip. */
  const cantSend =
    pending > 0
      ? 'Wait for images to finish attaching'
      : transcribing
        ? 'Wait for the narration to be transcribed'
        : 'Write a message first'

  const attach = (files: Iterable<File>) => attachFiles(files, meta.canvas)

  // While the agent works, Enter queues the message or steers its reply, as Settings says,
  // and ⌘↩ does the other. Steering needs a reply that can take it (`canSteer`): without
  // one, both queue.
  const steers = (other: boolean) =>
    running && meta.canSteer && (meta.whileWorking === 'steer') !== other
  const steering = steers(false)
  const otherKeys = shortcutText('sendOther')

  /** A send awaiting main; main queues while busy, so a repeat Enter would queue it twice. */
  const sending = useRef(false)

  // While the agent works, this steers its reply (`steer`, when main can) or queues the
  // message (meta.queue) instead of starting a turn.
  const submit = async (event?: FormEvent, steer = false) => {
    event?.preventDefault()
    if (!canSend || sending.current) return
    // Pieces are numbered in the order the message names them, and the images go in that order
    // (main has the picks in it already: they follow their markers).
    const { text: message, order } = serializeDraft(draft.doc)
    const sent = inTextOrder(attachments, order.image)
    const sentPaths = inTextOrder(pathAttachments, order.path)
    const clips = recordings.map((clip) => clip.id)
    const pathIds = sentPaths.map((item) => item.id)
    const files = sentPaths.map(({ path, name, kind, size, mimeType }) => ({
      path,
      name,
      kind,
      ...(size !== undefined ? { size } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
    }))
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
      pathIds,
    )
    try {
      // Keep the draft unless main took it (started the turn or queued it). Only what went
      // out clears: an image attached while sending stays for the next message.
      const accepted = await gui.send(message, images, clips, about, steer, files)
      settleSend(
        accepted,
        message,
        sent.map((image) => image.id),
        clips,
        about,
        pathIds,
      )
      setNotice(accepted ? null : 'Gui couldn’t send that message. Try again.')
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

  const mentions = useMentionMenu({
    text,
    caret: caretOffset(draft),
    attachments,
    pathAttachments,
    picks: meta.selection,
    onChoose: (at, kind, id) => {
      applyDraft(replaceRangeWithPiece(useChat.getState().draft, at.start, at.end, kind, id))
      input.current?.focus({ preventScroll: true })
    },
  })

  const onKeyDown = (event: KeyboardEvent) => {
    if (mentions.onKeyDown(event) || commands.onKeyDown(event)) return true
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault()
      // ⌘↩ while a permission card waits is Allow: the menu, or the chat panel, takes it first.
      void submit(undefined, steers(matchesShortcut(event, 'sendOther')))
      return true
    }
    // Esc while picking ends picking, as it does over the page; then it clears the picks, and
    // their markers with them.
    if (event.key === 'Escape' && !event.isComposing) {
      if (meta.selecting) {
        gui.stopSelecting()
        return true
      }
      if (meta.selection.length > 0) gui.clearSelection()
    }
    return false
  }

  const onPaste = (event: ClipboardEvent) => {
    const files = [...(event.clipboardData?.files ?? [])]
    const attachable =
      imageFiles(files).images.length > 0 || files.some((file) => gui.filePathOf(file) !== '')
    if (!attachable) return false
    void attach(files)
    const names = new Set(files.map((file) => file.name))
    const lines = (event.clipboardData?.getData('text/plain') ?? '').split(/[\r\n]+/)
    if (!lines.every((line) => !line.trim() || names.has(line.trim()))) return false
    event.preventDefault()
    return true
  }

  // Room at the message box's top right for Show conversation, so nothing runs under it.
  const cornered = onShowConversation ? 'pr-8' : undefined
  return (
    <ComposerSettled value={settled}>
      <form
        ref={formRef}
        onSubmit={(event) => void submit(event, steers(false))}
        onPointerDown={(event) => event.target === event.currentTarget && onGrab?.(event)}
        style={maxHeight ? { maxHeight } : undefined}
        // No line above it: the transcript fades out at its bottom edge instead (scroll-fade).
        className={cn(
          'flex min-h-0 shrink-0 flex-col gap-2 overflow-y-auto p-2',
          !maxHeight && 'max-h-3/5',
          onGrab && 'cursor-grab active:cursor-grabbing *:cursor-auto',
        )}
      >
        {/* Setting the agent up is the next step; it stands in for an error saying it isn't */}
        <AgentSetup meta={meta} className={shouldShowAgentSetup(meta) ? setupArrives : 'sr-only'} />
        {!shouldShowAgentSetup(meta) && <AgentStatus meta={meta} />}
        {unseenProblem && <ProblemsLine meta={meta} running={running} />}
        {firstMessage && meta.canSelect && meta.selection.length === 0 && !unseenProblem && (
          <Line tone="info" icon={MousePointer2}>
            Point something out in{' '}
            <TextButton onClick={() => gui.toggleSelect()}>Design mode</TextButton>{' '}
            <Kbd>{shortcutText('selectElement')}</Kbd>, or just ask.
          </Line>
        )}
        <QueuedMessages meta={meta} running={running} />
        {meta.selectionError && (
          <Line tone="error" role="alert">
            {meta.selectionError}
          </Line>
        )}
        {followUp && (
          <FollowUpCard
            number={followUp.index + 1}
            prompt={followUp.prompt}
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
        {mentions.element}
        {/* A soft fill that reads as a field without an outline; with the caret in it, a quiet
          hairline comes in. It takes a card's radius, as the cards stacked on it and the
          bubbles above it do. Popovers from the controls in it open off its edge
          (data-popover-anchor), not over it. */}
        <div
          data-popover-anchor=""
          className="relative rounded-lg border-hairline border-transparent bg-fill transition-colors focus-within:border-line-strong"
        >
          {dropping && <ImageDropOverlay />}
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
          {(attachments.length > 0 ||
            pending > 0 ||
            pathAttachments.length > 0 ||
            recordings.length > 0) && (
            <div className="flex flex-col gap-2 border-b border-line pb-2">
              {(attachments.length > 0 || pending > 0 || pathAttachments.length > 0) && (
                <div className={cn('flex flex-wrap items-center gap-1.5 px-2 pt-2', cornered)}>
                  {(attachments.length > 0 || pending > 0) && (
                    <ul
                      aria-label="Attached images"
                      className="flex flex-wrap items-center gap-1.5"
                    >
                      {attachments.map((image) => (
                        <li key={image.id} className={PLACE}>
                          <Thumbnail
                            size="sm"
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
                          <Thumbnail size="sm">
                            <Spinner />
                            <span className="sr-only">Preparing image</span>
                          </Thumbnail>
                        </li>
                      )}
                    </ul>
                  )}
                  {pathAttachments.length > 0 && (
                    <ul
                      aria-label="Attached files and folders"
                      className="flex flex-wrap items-center gap-1.5"
                    >
                      {pathAttachments.map((item) => (
                        <li key={item.id} className={cn(PLACE, 'max-w-full')}>
                          {item.kind === 'audio' ? (
                            <AudioAttachmentCard
                              item={item}
                              onRemove={() => {
                                removePathAttachments([item.id])
                                input.current?.focus({ preventScroll: true })
                              }}
                            />
                          ) : (
                            <PathAttachmentChip
                              item={item}
                              onRemove={() => {
                                removePathAttachments([item.id])
                                input.current?.focus({ preventScroll: true })
                              }}
                            />
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              {recordings.length > 0 && (
                <fieldset
                  aria-label="Attached recordings"
                  // A slim scrollbar, so the clips sit 8px in on both sides as the images do;
                  // clear of Show conversation as they are (cornered).
                  className={cn(
                    'flex max-h-36 flex-col gap-2 overflow-y-auto scrollbar-slim pl-2 scroll-stable-2',
                    attachments.length === 0 &&
                      pending === 0 &&
                      pathAttachments.length === 0 &&
                      'pt-2',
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
            </div>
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
              ...(Object.keys(mentions.inputAttributes).length > 0
                ? mentions.inputAttributes
                : commands.inputAttributes),
            }}
            placeholder={
              running
                ? steering
                  ? 'Steer the agent…'
                  : 'Queue a message…'
                : meta.selection.length > 0 ||
                    attachments.length > 0 ||
                    recordings.length > 0 ||
                    pathAttachments.length > 0
                  ? 'Describe the change…'
                  : `Ask ${meta.agentName}…`
            }
            className={cn(
              'block max-h-40 min-h-8.5 w-full overflow-y-auto bg-transparent pt-1.5 pb-1 pl-2.5 scroll-stable-2.5 text-fg',
              // Clear of Show conversation only where it sits: on the first line.
              onShowConversation &&
                attachments.length + pending + recordings.length + pathAttachments.length === 0 &&
                'scroll-stable-10',
            )}
          />
          {/* Said in full once, before the first message with Auto on; then the Auto control's
            tooltip says it. */}
          {firstMessage && meta.autoApprove && !meta.ownPermissions && !meta.autoNoteSeen && (
            <p className="px-2.5 pb-2 text-caption text-muted">
              Auto is on: your agent edits files, runs commands and reads anywhere without asking.
              It still asks you its own questions. Turn Auto off to review its requests.
            </p>
          )}
          {/* Said once per chat, until the next message: the agent can't use Gui's own tools,
            or didn't connect to them (tool-reach.ts). */}
          {meta.toolNotice && (
            <p data-tool-notice="" className="px-2.5 pb-2 text-caption text-muted">
              {withCode(meta.toolNotice)}
            </p>
          )}
          {/* A container: in a narrow panel, Auto and the model button get more compact. */}
          <div className="@container flex items-center gap-1 px-2 pb-2">
            <InsertMenuButton
              filesFull={
                attachments.length + pending >= MAX_IMAGES &&
                pathAttachments.length >= MAX_PATH_ATTACHMENTS
              }
              foldersFull={pathAttachments.length >= MAX_PATH_ATTACHMENTS}
              onAttachFiles={() => picker.current?.click()}
              onAttachFolders={() => {
                void gui.pickComposerFolders().then(attachPickedPaths)
              }}
              onOpenCommands={() => openCommandSlash()}
              onOpenMentions={() => openMentionAt()}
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
                void attach(files)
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
              className={HIT_AREA}
              variant="primary"
              label={running ? (steering ? 'Steer message' : 'Queue message') : 'Send'}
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
            />
            {/* Stop stays at the end while the agent works. */}
            {running && (
              <IconButton
                variant="secondary"
                className={HIT_AREA}
                label="Stop"
                shortcut="stop"
                icon={Square}
                filled
                onClick={() => {
                  // Stop goes once the agent has stopped: the keyboard stays in the message box.
                  input.current?.focus({ preventScroll: true })
                  gui.cancel()
                }}
              />
            )}
          </div>
        </div>
      </form>
    </ComposerSettled>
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

/** What arrives above the message box (a notice, the problems) rises in as a transcript row does. */
const ARRIVE = 'motion-safe:animate-row-in motion-reduce:animate-row-fade'

/** True once the composer has been on screen a frame (Composer's `settled`). */
const ComposerSettled = createContext(true)

/** ARRIVE, for something that shows up after the composer did; nothing if it came with it. */
function useArrive() {
  const settled = useContext(ComposerSettled)
  const [arrives] = useState(settled)
  return arrives ? ARRIVE : undefined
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
            onClick={() => dismissProblems(meta.problems.map((problem) => problem.id))}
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
