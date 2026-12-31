import type { Node } from 'prosemirror-model'
import type { EditorState, Transaction } from 'prosemirror-state'
import { create } from 'zustand'
import { MAX_FILES, MAX_IMAGES } from '../../../shared/bounded'
import { applyTurnUpdate, type ChatTurnUpdate } from '../../../shared/chat-transport'
import { fileLink, folderPath, fullFileLinks } from '../../../shared/file-links'
import { withoutMessageRefs, wordlessPrompt } from '../../../shared/image-refs'
import { replyRunning } from '../../../shared/stop-question'
import {
  type ChatFloat,
  type ChatMeta,
  type ChatSnapshot,
  type ImageAttachment,
  type Picked,
  type QueuedMessage,
  type RecordingAttachment,
  type Turn,
  UNSENT_PARTS,
} from '../../../shared/types'
import { gui } from '../lib/api'
import {
  appendText,
  createDraft,
  draftText,
  hasMessage,
  hasWords,
  insertPieces,
  type PieceKind,
  pieceIds,
  putBackPieces,
  removePieces,
  replaceText,
  schema,
  serializeDraft,
  setText,
  typedBehind,
} from './draft'
import { type DraftImage, ImageError, isImageFile, prepareImage } from './images'
import { applyInOrder, forgetSeen, type Move, markSeen, rowKeys, transition } from './transitions'

interface ChatStore {
  meta: ChatMeta | null
  turns: Turn[]
  turnsById: Record<string, Turn>
  turnIds: string[]
  /**
   * The message being written (draft.ts), which the message box shows and edits; kept here
   * so it survives the composer remounting on dock/float
   */
  draft: EditorState
  /** Images attached to the draft, already downscaled; kept here for the same reason */
  attachments: DraftImage[]
  pendingImages: number
  recordings: RecordingAttachment[]
  /** The earlier turn the draft follows up on (its Follow up button), by id */
  followUp: string | null
  /** Why an image wasn't attached; the composer shows it briefly */
  notice: string | null
  /** The errors whose bar the user closed (by id); a new error brings the bar back */
  dismissedProblems: string[]
  /** ⇧⌘M asked for the model picker; the composer's model button opens it and clears this */
  pickModel: boolean
  /** New chat while a reply runs: main asks the chat to ask before it stops; the composer does */
  askNewChat: boolean
  /** What the floating chat is drawn as, and its anchored corner (main sizes the view) */
  float: ChatFloat
  /**
   * Someone can see this page, as main says (`onChatSeen`): false while its tab is in the
   * background, the chat is hidden, or its window is minimized or hidden. Everything is still
   * taken in then, streamed text once a second (`receiveTurnUpdate`); only what's there to be
   * looked at stops (spinners, the Working count).
   */
  seen: boolean
}

export const useChat = create<ChatStore>(() => ({
  meta: null,
  turns: [],
  turnsById: {},
  turnIds: [],
  draft: newDraft(),
  attachments: [],
  pendingImages: 0,
  recordings: [],
  followUp: null,
  notice: null,
  dismissedProblems: [],
  pickModel: false,
  askNewChat: false,
  float: {
    form: 'panel',
    corner: { x: 'right', y: 'bottom' },
    seq: 0,
    collapsed: true,
    panelHeight: 0,
  },
  // Until main says otherwise: a spinner turning unseen costs little, one held still in sight
  // looks broken.
  seen: true,
}))

/** At most this many frames for the floating panel to grow from its message box. */
const GROW_FRAMES = 60

/** The panel shows the conversation and has stopped growing (or isn't floating at all). */
function panelShown() {
  const panel = document.querySelector<HTMLElement>('[data-chat-panel]')
  return !panel || (!panel.hasAttribute('data-collapsed') && panel.style.height === '')
}

/**
 * Runs `fn` once the floating panel shows the conversation: at once, unless it's the message
 * box alone, which grows first (`expandChat`). For what opens inside the panel (the model
 * picker, the archived chats), which the box has no room for.
 */
export function whenPanelShown(fn: () => void) {
  if (panelShown()) return fn()
  gui.expandChat()
  let left = GROW_FRAMES
  const check = () => (panelShown() || --left <= 0 ? fn() : requestAnimationFrame(check))
  requestAnimationFrame(check)
}

/** The permission card waiting longest for an answer, and its turn; null when none is. */
export function waitingCard(turns: Turn[]) {
  for (const turn of turns) {
    if (turn.status !== 'running') continue
    for (const item of turn.items) {
      if (item.kind === 'permission' && item.resolved === null) return { turnId: turn.id, item }
    }
  }
  return null
}

/**
 * What ⌘↩ (`allow`) or ⌘⌫ answers that card with: its Allow or Don't Allow, never an
 * "always". Null when no card waits or it doesn't offer that. Main's Agent menu answers
 * the same card the same way (`permissionAnswer` in tab.ts).
 */
export function keyedAnswer(turns: Turn[], allow: boolean) {
  const waiting = waitingCard(turns)
  const kind = allow ? 'allow_once' : 'reject_once'
  const option = waiting?.item.options.find((choice) => choice.kind === kind)
  if (!waiting || !option) return null
  return { turnId: waiting.turnId, itemId: waiting.item.id, optionId: option.optionId }
}

/** A float from main has arrived, so the snapshot's (possibly older) one doesn't apply. */
let floatReceived = false
/** The same for whether the page is in sight. */
let seenReceived = false
/** The page's first snapshot came: the one that brings back an unsent message (`restoreUnsent`). */
let loaded = false

/**
 * In sight or out of it. Out of sight, whatever turns or sweeps for as long as it's there
 * holds still (`data-unseen` in styles.css) and the Working count stops (turn-view.tsx).
 */
function setSeen(seen: boolean) {
  if (seen === useChat.getState().seen) return
  // Back in sight, the first frame drawn has everything.
  flushUnseen()
  document.documentElement.toggleAttribute('data-unseen', !seen)
  useChat.setState({ seen })
}

/** Puts the keyboard in the message box, as a control that's going away hands it on. */
export function focusComposer() {
  document.querySelector<HTMLElement>('[data-composer]')?.focus({ preventScroll: true })
}

/**
 * A press of New chat. The button goes with the conversation: the new chat's first message starts
 * in the message box. With a reply running it asks first, and a no goes back to the button.
 */
export function startNewChat(meta: ChatMeta) {
  if (!replyRunning(meta)) focusComposer()
  gui.newSession()
}

/**
 * Whether the thing a piece in the draft stands for is still attached. A pick dropped lately
 * may come back with its marker (⌘Z, a paste after a cut), as main still has it (`syncPicks`).
 */
export function pieceAttached(kind: PieceKind, id: string): boolean {
  switch (kind) {
    case 'image':
      return useChat.getState().attachments.some((image) => image.id === id)
    case 'pick':
      return pickById(id) !== null
    case 'file':
      return true
  }
}

// Picks and their markers. Main holds the picks (meta.selection), the draft holds a marker
// for each (a 'pick' piece), and they live and die together: a new pick puts its marker at
// the caret; a pick main drops (clicked again, Esc, a new chat) takes its marker; a marker
// deleted drops its pick, and one brought back brings its pick back; and the picks follow the
// markers' order in the text, so the page's numbers are the markers'.

/** Picks seen lately, by id, newest last: what a marker draws, and what can come back. */
const pickCache = new Map<string, Picked>()
/** Kept as main keeps dropped picks to bring back (tab.ts MAX_DROPPED_PICKS), and the live ones. */
const MAX_CACHED_PICKS = 100
/** Picks whose marker was deleted, until main has dropped them. */
const dropping = new Set<string>()
/** Markers brought back, until main says whether their picks came back with them. */
const restoring = new Set<string>()
/** Picks that went out with the message being sent: their markers go when it clears. */
let sendingPicks = new Set<string>()
/** The draft's markers as of the last sync, in order. */
let syncedPicks: string[] = []
/** The last markers taken out with their picks: a double-click's second click brings them back. */
let takenOut: Transaction | null = null
let syncQueued = false

/** A pick the draft can draw: picked now, or seen lately. */
export function pickById(id: string): Picked | null {
  return (
    useChat.getState().meta?.selection.find((picked) => picked.id === id) ??
    pickCache.get(id) ??
    null
  )
}

function rememberPick(picked: Picked) {
  pickCache.delete(picked.id)
  pickCache.set(picked.id, picked)
  const [oldest] = pickCache.keys()
  if (pickCache.size > MAX_CACHED_PICKS) pickCache.delete(oldest)
}

/** After this change is done (never inside a store update): picks and markers agree again. */
function queueSyncPicks() {
  if (syncQueued) return
  syncQueued = true
  queueMicrotask(() => {
    syncQueued = false
    syncPicks()
  })
}

function syncPicks() {
  const { meta, draft } = useChat.getState()
  if (!meta) return
  const picks = meta.selection
  for (const picked of picks) rememberPick(picked)
  const picked = new Set(picks.map((pick) => pick.id))
  for (const id of dropping) if (!picked.has(id)) dropping.delete(id)
  const marked = pieceIds(draft.doc, 'pick')
  const was = new Set(syncedPicks)
  const settling = (id: string) => restoring.has(id) || sendingPicks.has(id)
  // Main dropped these picks since: their markers go.
  const gone = marked.filter((id) => !picked.has(id) && was.has(id) && !settling(id))
  // The user deleted these markers: their picks go.
  const dropped = syncedPicks.filter(
    (id) => !marked.includes(id) && picked.has(id) && !dropping.has(id),
  )
  // Markers back in the text (⌘Z, a paste) whose picks were dropped: they come back too.
  const back = marked.filter((id) => !picked.has(id) && !was.has(id) && !settling(id))
  // New picks: a marker each, at the caret.
  const fresh = picks
    .map((pick) => pick.id)
    .filter((id) => !marked.includes(id) && !was.has(id) && !dropping.has(id))
  if (gone.length)
    editDraft((current) => {
      takenOut = removePieces(current, 'pick', gone)
      return takenOut
    })
  if (fresh.length)
    editDraft(
      (current) =>
        (takenOut && putBackPieces(current, takenOut, 'pick', fresh)) ||
        insertPieces(current, 'pick', fresh),
    )
  const order = pieceIds(useChat.getState().draft.doc, 'pick')
  syncedPicks = order
  const named = order.filter((id) => picked.has(id))
  const shown = picks.map((pick) => pick.id).filter((id) => order.includes(id))
  const reordered = named.some((id, i) => id !== shown[i])
  if (!dropped.length && !back.length && !reordered) return
  for (const id of dropped) dropping.add(id)
  for (const id of back) restoring.add(id)
  void gui
    .arrangeSelection(order, dropped)
    .catch(() => undefined)
    .finally(() => {
      // A pick main no longer had stays dropped: its marker goes on the next sync.
      for (const id of back) restoring.delete(id)
      queueSyncPicks()
    })
}

/** What the next message sends goes out: its picks' markers stay until the composer clears. */
function sendingWith(picks: string[]) {
  sendingPicks = new Set(picks)
}

function sentDone() {
  if (sendingPicks.size === 0) return
  sendingPicks = new Set()
  queueSyncPicks()
}

function newDraft(text = ''): EditorState {
  return createDraft(text, pieceAttached)
}

/** A change to the draft that isn't typing (typeDraft). */
export function applyDraft(tr: Transaction) {
  useChat.setState(({ draft }) => ({ draft: draft.apply(tr) }))
}

const TYPED_EVERY_MS = 1000
let typedAt = Number.NEGATIVE_INFINITY

/**
 * A change made in the message box itself. Main hears of it, so the agent starts with the first
 * words (`draftTyped`); a message put there any other way (brought back, an example) isn't typed.
 */
export function typeDraft(tr: Transaction) {
  applyDraft(tr)
  if (!tr.docChanged) return
  if (!hasWords(useChat.getState().draft.doc)) typedAt = Number.NEGATIVE_INFINITY
  else if (performance.now() - typedAt >= TYPED_EVERY_MS) {
    typedAt = performance.now()
    gui.draftTyped()
  }
}

function editDraft(change: (draft: EditorState) => Transaction) {
  applyDraft(change(useChat.getState().draft))
}

/** The draft reads `text` instead, as one step ⌘Z undoes. */
export function setDraft(text: string) {
  editDraft((draft) => setText(draft, text))
}

/** The draft's text (draftText) changed to `text` by a control outside it, caret at `caret`. */
export function replaceDraftText(text: string, caret: number) {
  editDraft((draft) => replaceText(draft, text, caret))
}

/** An empty draft, with nothing to undo: ⌘Z goes back to undoing the agent's changes. */
function clearDraft() {
  useChat.setState({ draft: newDraft() })
}

const UNSENT_DEBOUNCE_MS = 250
/** Typing on without a pause, main still hears of it this often: it keeps the message on disk. */
const UNSENT_MAX_WAIT_MS = 1000
const pendingUnsent = new Set<(typeof UNSENT_PARTS)[number]>()
let unsentTimer: ReturnType<typeof setTimeout> | null = null
/** When the oldest change main hasn't heard of was made. */
let unsentSince = 0

/** Sends any queued unsent draft/attachment parts to main immediately. */
export function flushUnsent() {
  if (unsentTimer) {
    clearTimeout(unsentTimer)
    unsentTimer = null
  }
  if (pendingUnsent.size === 0) return
  const state = useChat.getState()
  const parts = [...pendingUnsent]
  pendingUnsent.clear()
  for (const part of parts) {
    const now = part === 'draft' ? state.draft.doc : state[part]
    // Without a canvas image's full-quality copy, a Blob, which JSON can't hold.
    gui.keepUnsent(
      part,
      JSON.stringify(now, (key, value) => (key === 'asset' ? undefined : value)),
    )
  }
}

/**
 * Main has everything this page shows except the message being written, so each part of that
 * goes to main as it changes: a chat that froze or crashed loads again with it. Coalesced over
 * a short debounce window while typing, and flushed immediately on send or page unload.
 */
function keepUnsent(state: ChatStore, previous: ChatStore) {
  let changed = false
  for (const part of UNSENT_PARTS) {
    const now = part === 'draft' ? state.draft.doc : state[part]
    const before = part === 'draft' ? previous.draft.doc : previous[part]
    if (now === before) continue
    pendingUnsent.add(part)
    changed = true
  }
  if (!changed) return
  if (unsentTimer) clearTimeout(unsentTimer)
  else unsentSince = performance.now()
  const left = unsentSince + UNSENT_MAX_WAIT_MS - performance.now()
  unsentTimer = setTimeout(flushUnsent, Math.min(UNSENT_DEBOUNCE_MS, Math.max(0, left)))
}

/** ⌘ goes down before the Q, W or menu that may close Gui: what was just typed is kept first. */
function flushBeforeShortcut(event: KeyboardEvent) {
  if (event.key === 'Meta' || event.key === 'Control') flushUnsent()
}

/** Puts back what was being written, unless there's something in the box. */
function restoreUnsent({ draft, ...rest }: NonNullable<ChatSnapshot['unsent']>) {
  const now = useChat.getState()
  if (draftText(now.draft.doc) || now.attachments.length || now.recordings.length || now.followUp)
    return
  for (const [part, json] of Object.entries(rest)) useChat.setState({ [part]: JSON.parse(json) })
  if (!draft) return
  const doc = schema.nodeFromJSON(JSON.parse(draft))
  useChat.setState({ draft: createDraft(doc, pieceAttached) })
}

/** What's in the box was the last project's. Main waits to hear that it's empty. */
function emptyBox() {
  useChat.setState({ draft: newDraft(), attachments: [], recordings: [], followUp: null })
  flushUnsent()
}

/** Whether the draft has anything to send besides its images and picks. */
export const draftHasWords = (draft: EditorState) => hasMessage(draft.doc)

/** Follow up on an earlier turn: the composer shows it, and the next message takes it along. */
export function setFollowUp(followUp: string | null) {
  useChat.setState({ followUp })
}

export const FEEDBACK_SENT = 'Sent to the terminal. Look for the reply there.'

export function setNotice(notice: string | null) {
  useChat.setState({ notice })
}

export function dismissProblems(ids: string[]) {
  useChat.setState({ dismissedProblems: ids })
}

/** Images join the strip, and each is a piece at the caret, where typing goes on. */
function attachImages(images: DraftImage[]) {
  if (images.length === 0) return
  useChat.setState(({ attachments }) => ({ attachments: [...attachments, ...images] }))
  editDraft((draft) =>
    insertPieces(
      draft,
      'image',
      images.map((image) => image.id),
    ),
  )
  focusComposer()
}

/**
 * Files and folders as pieces at the caret, each path once. Returns what to say about one that
 * couldn't go in: `problem`, or that it couldn't.
 */
function attachPaths(files: File[], folders?: Set<File>, problem?: string) {
  const had = pieceIds(useChat.getState().draft.doc, 'file')
  const paths = new Set(had)
  let notice: string | null = null
  for (const file of files) {
    const found = gui.filePathOf(file)
    const path = folders?.has(file) ? folderPath(found) : found
    if (!found || !fileLink(path)) notice ??= problem ?? `Couldn’t attach ${file.name}.`
    else if (paths.size < MAX_FILES || paths.has(path)) paths.add(path)
    else notice = `Up to ${MAX_FILES} files or folders per message.`
  }
  const added = [...paths].slice(had.length)
  if (added.length > 0) {
    editDraft((draft) => insertPieces(draft, 'file', added))
    focusComposer()
  }
  return notice
}

/** Images go along as images, everything else as a path; so does an image Gui can't read. */
export async function attachFiles(files: File[], canvas: boolean, folders?: Set<File>) {
  const isImage = (file: File) => isImageFile(file) && !folders?.has(file)
  const images = files.filter(isImage)
  const notice = attachPaths(
    files.filter((file) => !isImage(file)),
    folders,
  )
  const { attachments, pendingImages } = useChat.getState()
  const room = Math.max(0, MAX_IMAGES - attachments.length - pendingImages)
  const accepted = images.slice(0, room)
  setNotice(images.length > room ? `Up to ${MAX_IMAGES} images per message.` : notice)
  const settle = (change: number) =>
    useChat.setState(({ pendingImages }) => ({ pendingImages: pendingImages + change }))
  settle(accepted.length)
  for (const file of accepted) {
    try {
      attachImages([await prepareImage(file, canvas)])
    } catch (error) {
      const problem = attachPaths(
        [file],
        undefined,
        error instanceof ImageError ? error.message : undefined,
      )
      if (problem) setNotice(problem)
    } finally {
      settle(-1)
    }
  }
}

/**
 * A narrated clip's transcript came in. With nothing typed yet, what was said becomes the
 * message, to read over (and fix a misheard word) before sending.
 */
function updateRecording(clip: RecordingAttachment) {
  const { recordings, draft } = useChat.getState()
  if (!recordings.some((other) => other.id === clip.id)) return
  const said = clip.narration?.status === 'done' ? (clip.narration.text ?? '').trim() : ''
  useChat.setState({
    recordings: recordings.map((other) => (other.id === clip.id ? clip : other)),
  })
  // Attached images' pieces aren't writing: the words go after them.
  if (said && !hasWords(draft.doc)) editDraft((current) => appendText(current, said))
}

export function removeRecordings(ids: string[], discard = false) {
  useChat.setState(({ recordings }) => ({
    recordings: recordings.filter((clip) => !ids.includes(clip.id)),
  }))
  if (discard)
    for (const id of ids)
      void gui.discardRecording(id).catch(() => setNotice('Couldn’t remove the recording.'))
}

export function removeAttachments(ids: string[]) {
  const { attachments } = useChat.getState()
  if (!attachments.some((image) => ids.includes(image.id))) return
  useChat.setState({ attachments: attachments.filter((image) => !ids.includes(image.id)) })
  editDraft((draft) => removePieces(draft, 'image', ids))
}

/** An image main prepared for the draft, such as a screenshot of the preview. */
function attachFromMain(image: ImageAttachment) {
  const { attachments, pendingImages } = useChat.getState()
  if (attachments.length + pendingImages >= MAX_IMAGES) {
    setNotice(`Up to ${MAX_IMAGES} images per message.`)
    return
  }
  attachImages([
    { ...image, id: crypto.randomUUID(), size: Math.floor((image.data.length * 3) / 4) },
  ])
}

/**
 * ⇧⌘M: the composer's picker (its models, or its agents for an agent with none). Main shows
 * the chat first; the composer may still be on its way (from a bubble), so its button opens
 * the picker once it's there.
 */
function chooseModel() {
  if (!useChat.getState().meta) return
  useChat.setState({ pickModel: true })
}

function applySnapshot(snapshot: ChatSnapshot) {
  // History, not news: none of it fades in.
  for (const turn of snapshot.turns) markSeen(rowKeys(turn))
  markSeen(snapshot.meta.queue.map((item) => `queue:${item.id}`))
  transportTurns = new Map(snapshot.turns.map((turn) => [turn.id, turn]))
  revisions = new Map(Object.entries(snapshot.revisions ?? {}))
  useChat.setState({
    meta: snapshot.meta,
    turns: snapshot.turns,
    turnsById: Object.fromEntries(transportTurns),
    turnIds: snapshot.turns.map((turn) => turn.id),
  })
}

function upsertTurn(turn: Turn) {
  // Whatever arrives while the transcript isn't drawn has no first appearance to show.
  if (!transcriptShown()) markSeen(rowKeys(turn))
  useChat.setState(({ turns }) => {
    const index = turns.findIndex((t) => t.id === turn.id)
    if (index === -1) {
      const next = [...turns, turn].sort((a, b) => a.index - b.index)
      return {
        turns: next,
        turnsById: { ...useChat.getState().turnsById, [turn.id]: turn },
        turnIds: next.map((t) => t.id),
      }
    }
    const next = turns.slice()
    next[index] = turn
    return { turns: next, turnsById: { ...useChat.getState().turnsById, [turn.id]: turn } }
  })
}

function transcriptShown() {
  const { meta, float } = useChat.getState()
  return document.visibilityState === 'visible' && (meta?.docked || float.form === 'panel')
}

// Elements that move between states, by what they show.
const composerInput = () => document.querySelector('[data-composer]')
const userMessage = (turnId: string) => () =>
  document.querySelector(`[data-user-message="${CSS.escape(turnId)}"]`)
const queueItem = (id: string) => () =>
  document.querySelector(`[data-queue-item="${CSS.escape(id)}"]`)
const steerMessage = (itemId: string) => () =>
  document.querySelector(`[data-steer-message="${CSS.escape(itemId)}"]`)
const permission = (itemId: string) => () =>
  document.querySelector(`[data-permission="${CSS.escape(itemId)}"]`)

/** A terminal reply produces no local turn to clear the draft. Keep edits made in flight. */
export async function sendFeedback(requestId: string, draft: EditorState) {
  const { text, order } = serializeDraft(draft.doc)
  if (useChat.getState().draft.doc !== draft.doc || order.file.length || order.image.length) {
    return false
  }
  sendingWith(order.pick)
  flushUnsent()
  try {
    const accepted = await gui.sendFeedback(requestId, text, order.pick)
    if (accepted && useChat.getState().draft.doc === draft.doc) {
      clearDraft()
      flushUnsent()
    }
    return accepted
  } finally {
    sentDone()
  }
}

interface Sent {
  prompt: string
  /** The box as it went out, to tell from it what's typed before it clears */
  doc: Node
  images: string[]
  picks: string[]
  recordings: string[]
  followUp: string | null
  at: number
  /** Main took it, but its turn (or queued message) hasn't arrived: clears the composer soon */
  fallback?: ReturnType<typeof setTimeout>
}

/** The message the composer just sent, until its turn or queued message arrives. */
let sent: Sent | null = null
/** How long a sent message waits for main's turn (or queued message) to rise into. */
const SENT_WINDOW_MS = 3000
/** How long main's answer waits for the turn before the composer clears without the rise. */
const SENT_CLEAR_MS = 300

/**
 * The composer is sending `text` with the draft images `images` and the picks `picks` (by id):
 * when main's turn or queued message for it arrives, it rises out of the composer as the
 * composer clears.
 */
export function noteSend(
  text: string,
  images: string[],
  picks: string[] = [],
  recordings: string[] = [],
  followUp: string | null = null,
) {
  const { doc } = useChat.getState().draft
  sent = { prompt: text, doc, images, picks, recordings, followUp, at: performance.now() }
  sendingWith(picks)
}

/**
 * Main answered the send. Taken, the composer clears: with the turn's arrival (the rise owns
 * the clear, so the rise starts from the text), or shortly after if that doesn't come. Not
 * taken, the draft stays as it was.
 */
export function settleSend(
  accepted: boolean,
  text: string,
  images: string[],
  recordings: string[] = [],
  followUp: string | null = null,
) {
  const pending = sent
  if (!accepted) {
    if (pending?.fallback) clearTimeout(pending.fallback)
    sent = null
    sentDone()
    return
  }
  if (pending && !pending.fallback) {
    pending.fallback = setTimeout(() => {
      if (sent !== pending) return
      sent = null
      applyInOrder(() => clearSent(pending))
    }, SENT_CLEAR_MS)
    return
  }
  // Already risen (or rising, its update about to apply): this only finds it done.
  applyInOrder(() => clearSent({ prompt: text, images, recordings, followUp }))
}

/** Takes the sent message if `prompt` is it, still fresh. */
function takeSent(prompt: string) {
  const match =
    sent !== null &&
    performance.now() - sent.at < SENT_WINDOW_MS &&
    (sent.prompt === prompt || sent.prompt === '')
  const taken = match ? sent : null
  if (taken?.fallback) clearTimeout(taken.fallback)
  if (match) sent = null
  return taken
}

/**
 * Empties the composer of what was sent. Typed on behind it before it cleared, only what's new
 * stays: with the message still in front of it, that would go out a second time. Changed any
 * other way since, the composer keeps it all.
 */
function clearSent({
  prompt,
  doc,
  images,
  recordings,
  followUp,
}: Pick<Sent, 'prompt' | 'images' | 'recordings' | 'followUp'> & { doc?: Node }) {
  const { draft } = useChat.getState()
  if (serializeDraft(draft.doc).text === prompt) clearDraft()
  else if (doc && serializeDraft(doc).text === prompt) {
    const rest = typedBehind(draft, doc)
    if (rest) useChat.setState({ draft: createDraft(rest, pieceAttached) })
  }
  if (followUp && useChat.getState().followUp === followUp) setFollowUp(null)
  removeAttachments(images)
  removeRecordings(recordings)
  sentDone()
  flushUnsent()
}

/** Queued messages the user removed: they leave, rather than wait for a turn to move into. */
const removing = new Set<string>()

export function noteRemoveQueued(id: string) {
  removing.add(id)
}

/** Queued messages the user sent into the reply under way: they move into it when it takes them. */
const steeringQueued = new Set<string>()

export function noteSteerQueued(id: string) {
  steeringQueued.add(id)
}

/**
 * A queued message main just took off the queue to start its turn, or to add to the reply
 * under way ("Send now"): the queue's update waits for that turn (main sends it next) so the
 * message can move into the transcript.
 */
let starting: { meta: ChatMeta; item: QueuedMessage; timer: ReturnType<typeof setTimeout> } | null =
  null
/** Longer than main takes between the two; past it the queue updates on its own. */
const STARTING_WAIT_MS = 150

function releaseStarting() {
  if (!starting) return null
  clearTimeout(starting.timer)
  const held = starting
  starting = null
  // Removals that came in while it waited are done with too.
  for (const id of removing) {
    if (!held.meta.queue.some((item) => item.id === id)) removing.delete(id)
  }
  return held
}

/** `meta` with the queue as it's shown now: only the queue waits for the starting turn. */
function withShownQueue(meta: ChatMeta): ChatMeta {
  return { ...meta, queue: useChat.getState().meta?.queue ?? meta.queue }
}

/** Queued messages moving, entering and leaving between two queues. */
function queueMoves(before: QueuedMessage[], after: QueuedMessage[]): Move[] {
  const ids = new Set([...before, ...after].map((item) => item.id))
  const known = new Set(before.map((item) => item.id))
  const kept = new Set(after.map((item) => item.id))
  return [...ids].map((id) => ({
    name: `queue-${id}`,
    from: known.has(id) ? queueItem(id) : () => null,
    to: kept.has(id) ? queueItem(id) : () => null,
    enters: !known.has(id),
  }))
}

function onMeta(meta: ChatMeta) {
  const before = useChat.getState().meta?.queue ?? []
  const after = meta.queue
  const removed = before.filter((item) => !after.some((other) => other.id === item.id))
  const added = after.filter((item) => !before.some((other) => other.id === item.id))
  const apply = () => useChat.setState({ meta })

  if (starting) {
    // Newer news while a queued message starts: the queue waits on with the latest,
    // everything else applies now.
    starting.meta = meta
    applyInOrder(() => useChat.setState({ meta: withShownQueue(meta) }))
    return
  }
  // One message gone while idle, and the user didn't remove it: main took it to start its
  // turn (the next in line, or one sent from the middle of the queue).
  // Or, going now while one runs, main added it to that turn's reply.
  const [gone] = removed
  const idle = !useChat.getState().turns.some((turn) => turn.status === 'running')
  const steered = gone !== undefined && steeringQueued.has(gone.id)
  for (const item of removed) steeringQueued.delete(item.id)
  if (gone && removed.length === 1 && (idle || steered) && !removing.has(gone.id)) {
    const timer = setTimeout(() => {
      const held = releaseStarting()
      if (held)
        transition(() => useChat.setState({ meta: held.meta }), queueMoves(before, held.meta.queue))
    }, STARTING_WAIT_MS)
    starting = { meta, item: gone, timer }
    applyInOrder(() => useChat.setState({ meta: withShownQueue(meta) }))
    return
  }
  for (const item of removed) removing.delete(item.id)

  if (removed.length === 0 && added.length === 0) {
    // The same messages, edited or rearranged: a new order moves, an edit just lands.
    const reordered = before.some((item, index) => item.id !== after[index]?.id)
    if (reordered) transition(apply, queueMoves(before, after))
    else applyInOrder(apply)
    return
  }
  const moves = queueMoves(before, after)
  const [newest] = added
  const message = newest && takeSent(newest.prompt)
  if (newest && message) {
    // Sent while the agent works: it rises from the composer into the queue.
    const index = moves.findIndex((move) => move.name === `queue-${newest.id}`)
    moves[index] = {
      name: `queue-${newest.id}`,
      from: composerInput,
      to: queueItem(newest.id),
      reflow: true,
    }
    transition(
      () => {
        apply()
        clearSent(message)
      },
      moves,
      [`queue:${newest.id}`],
    )
    return
  }
  transition(
    apply,
    moves,
    added.map((item) => `queue:${item.id}`),
  )
}

function onTurn(turn: Turn) {
  if (turn.status !== 'cancelled') {
    applyTurn(turn)
    return
  }
  // In order, as its own update is: a stop can come while the message still rises out of the
  // box, before the turn is here and the box has emptied.
  let stopped = false
  applyInOrder(() => {
    stopped = useChat.getState().turnsById[turn.id]?.status === 'running'
  })
  applyTurn(turn)
  applyInOrder(() => {
    if (stopped) restoreStopped(turn)
  })
}

/**
 * A reply the user stopped: its message goes back in the box to edit and send again, unless
 * they've started another. Gui's own words stay put: a text edit's message, or what images or
 * a recording went with when the user wrote nothing.
 */
function restoreStopped(turn: Turn) {
  if (!turn.stoppedByUser || turn.textEdit || turn.editedFile) return
  const { draft, attachments, recordings, followUp } = useChat.getState()
  if (draftHasWords(draft) || attachments.length > 0 || recordings.length > 0 || followUp) return
  const images = turn.attachments?.length ?? 0
  if (turn.prompt === wordlessPrompt(images, turn.recordings?.length ?? 0)) return
  const text = withoutMessageRefs(turn.prompt, { images, picks: turn.context.length })
  if (!text) return
  setDraft(text)
  // The agent can take seconds to stop. Busy with a waiting message by then, or in the model picker
  // or the archive, they keep the keyboard.
  if (!document.activeElement?.closest('[data-queue-item], [role="dialog"]')) focusComposer()
}

/**
 * The row of the waiting message they were on is going: it went out by itself. An edit it went
 * without (`edited`, its field) goes on in the box, with the caret where it was: its last words alone
 * would make no message. Beside something else written there they'd be sent with that, so then the
 * box stays as it is.
 */
export function leaveQueued(
  item: QueuedMessage,
  edited: { value: string; selectionEnd: number } | null,
) {
  const { draft, attachments, recordings, followUp, meta } = useChat.getState()
  // Still waiting: only the list around it is drawn anew.
  if (meta?.queue.some((one) => one.id === item.id)) return
  const busy =
    draftText(draft.doc) || attachments.length > 0 || recordings.length > 0 || followUp !== null
  if (edited && busy) return
  const words = edited && fullFileLinks(edited.value, item.prompt)
  // Unless nothing was changed yet: all of it has gone out.
  if (edited && words && words !== item.prompt) {
    // What it carried has gone with it.
    const text = withoutMessageRefs(words, {
      images: item.attachments.length,
      picks: item.context.length,
    })
    setDraft(text + (/\s+$/.exec(edited.value)?.[0] ?? ''))
    const after = edited.value.slice(edited.selectionEnd)
    // A label or a file after the caret is of another length in the box: it stays at the end.
    if (after && !after.includes('['))
      editDraft((now) => {
        const all = draftText(now.doc)
        return replaceText(now, all, Math.max(0, all.length - after.length))
      })
  }
  focusComposer()
}

/**
 * How tall the view gets for a turn that starts: the floating chat grows from its message box
 * alone as main sends one (tab-chat-panel.ts). 0 when it's the panel already, or isn't floating.
 */
function heightForTurn() {
  const { form, collapsed, panelHeight } = useChat.getState().float
  return form === 'panel' && collapsed ? panelHeight : 0
}

function applyTurn(turn: Turn) {
  const existing = useChat.getState().turnsById[turn.id]
  if (!existing) {
    const held = starting?.item.prompt === turn.prompt ? releaseStarting() : null
    if (held) {
      // The queued message becomes the new turn's message.
      transition(
        () => {
          useChat.setState({ meta: held.meta })
          upsertTurn(turn)
        },
        [
          {
            name: 'chat-message',
            from: queueItem(held.item.id),
            to: userMessage(turn.id),
            reflow: true,
          },
          ...queueMoves(useChat.getState().meta?.queue ?? [], held.meta.queue).filter(
            (move) => move.name !== `queue-${held.item.id}`,
          ),
        ],
        [`${turn.id}:user`],
        heightForTurn(),
      )
      return
    }
    const message = turn.status === 'running' && turn.prompt ? takeSent(turn.prompt) : null
    if (message) {
      transition(
        () => {
          upsertTurn(turn)
          clearSent(message)
        },
        [{ name: 'chat-message', from: composerInput, to: userMessage(turn.id), reflow: true }],
        [`${turn.id}:user`],
        heightForTurn(),
      )
      return
    }
    applyInOrder(() => upsertTurn(turn))
    return
  }
  // A message sent now, taken into the reply: its queued row becomes the bubble in the turn.
  const steered = starting
    ? turn.items.find(
        (item) =>
          item.kind === 'steer' &&
          item.prompt === starting?.item.prompt &&
          !existing.items.some((old) => old.id === item.id),
      )
    : undefined
  const held = steered ? releaseStarting() : null
  if (steered && held) {
    transition(
      () => {
        useChat.setState({ meta: held.meta })
        upsertTurn(turn)
      },
      [
        {
          name: 'chat-message',
          from: queueItem(held.item.id),
          to: steerMessage(steered.id),
          reflow: true,
        },
        ...queueMoves(useChat.getState().meta?.queue ?? [], held.meta.queue).filter(
          (move) => move.name !== `queue-${held.item.id}`,
        ),
      ],
      [steered.id],
    )
    return
  }
  // Steered from the message box: it rises into the reply, as a sent message rises into its turn.
  const fresh = turn.items.find(
    (item) => item.kind === 'steer' && !existing.items.some((old) => old.id === item.id),
  )
  const message = fresh?.kind === 'steer' ? takeSent(fresh.prompt) : null
  if (fresh && message) {
    transition(
      () => {
        upsertTurn(turn)
        clearSent(message)
      },
      [{ name: 'chat-message', from: composerInput, to: steerMessage(fresh.id), reflow: true }],
      [fresh.id],
    )
    return
  }
  // A permission card answered (or expired) collapses into the line that records it.
  const answered = turn.items.filter(
    (item) =>
      item.kind === 'permission' &&
      item.resolved !== null &&
      existing.items.some(
        (old) => old.id === item.id && old.kind === 'permission' && old.resolved === null,
      ),
  )
  if (answered.length === 0) {
    applyInOrder(() => upsertTurn(turn))
    return
  }
  transition(
    () => upsertTurn(turn),
    answered.map((item, i) => ({
      name: `chat-permission-${i}`,
      from: permission(item.id),
      to: permission(item.id),
      reflow: true,
    })),
  )
}

function onReset(snapshot: ChatSnapshot) {
  // The snapshot has them, or they're another chat's.
  dropUnseen()
  cancelRecoveryRetry()
  recoveryRequired = false
  const generation = ++recoveryGeneration
  recovering = true
  recoveryUpdates = []
  recoveryMeta = null
  releaseStarting()
  steeringQueued.clear()
  if (sent?.fallback) clearTimeout(sent.fallback)
  sent = null
  // The project opened in a page that was here already: what its box had when Gui closed.
  if (snapshot.unsent) restoreUnsent(snapshot.unsent)
  else if (snapshot.unsent === null) emptyBox()
  applyInOrder(() => {
    if (generation !== recoveryGeneration) return
    forgetSeen()
    applySnapshot(snapshot)
    if (useChat.getState().notice === RECOVERY_FAILURE_NOTICE) setNotice(null)
    recovering = false
    if (recoveryMeta) onMeta(recoveryMeta)
    recoveryMeta = null
    const queued = recoveryUpdates
    recoveryUpdates = []
    for (const update of queued) onTurnUpdate(update)
  })
}

let transportTurns = new Map<string, Turn>()
let revisions = new Map<string, number>()
let recoveryGeneration = 0
let recovering = false
let recoveryRequired = false
let recoveryRetry: ReturnType<typeof setTimeout> | null = null
const RECOVERY_DELAYS_MS = [250, 750]
const RECOVERY_FAILURE_NOTICE =
  'Couldn’t refresh the chat after three attempts. Reload the chat to try again.'

function cancelRecoveryRetry() {
  if (recoveryRetry) clearTimeout(recoveryRetry)
  recoveryRetry = null
}
let recoveryMeta: ChatMeta | null = null
let recoveryUpdates: ChatTurnUpdate[] = []

/** How often the text streamed into a chat nobody can see is drawn. */
const UNSEEN_DRAW_MS = 1000
/** As many updates as wait for that: a hidden page's timers may run only once a minute. */
const MAX_UNSEEN_UPDATES = 60
/** Streamed text nobody can see yet, in the order it came. */
let unseenUpdates: ChatTurnUpdate[] = []
let unseenTimer: ReturnType<typeof setTimeout> | null = null

function dropUnseen() {
  if (unseenTimer) clearTimeout(unseenTimer)
  unseenTimer = null
  const updates = unseenUpdates
  unseenUpdates = []
  return updates
}

/** Applies what waits, in order; one that fails doesn't take the rest with it. */
function flushUnseen() {
  for (const update of dropUnseen()) {
    try {
      onTurnUpdate(update)
    } catch (error) {
      reportError(error)
    }
  }
}

/** Only text added to the end of what's there: nothing but the transcript reads it. */
function onlyText(update: ChatTurnUpdate) {
  return (
    update.kind === 'patch' &&
    !update.order &&
    Object.keys(update.fields).length === 0 &&
    update.items.every((item) => item.kind === 'append')
  )
}

/**
 * Each update as it comes, except text streaming into a chat nobody can see: parsing and
 * drawing that 30 times a second is work for nothing, so it waits to be drawn together. Anything
 * else (a step, a permission card, the reply's end) goes in at once, after the text before it.
 */
function receiveTurnUpdate(update: ChatTurnUpdate) {
  if (useChat.getState().seen || recovering || recoveryRequired || !onlyText(update)) {
    flushUnseen()
    onTurnUpdate(update)
    return
  }
  unseenUpdates.push(update)
  if (unseenUpdates.length >= MAX_UNSEEN_UPDATES) flushUnseen()
  else unseenTimer ??= setTimeout(flushUnseen, UNSEEN_DRAW_MS)
}

function onTurnUpdate(update: ChatTurnUpdate) {
  if (recovering) {
    recoveryUpdates.push(update)
    return
  }
  if (recoveryRequired) {
    recoveryUpdates.push(update)
    refreshTransport()
    return
  }
  const id = update.kind === 'snapshot' ? update.turn.id : update.id
  const revision = revisions.get(id)
  // A recovered snapshot may already include this queued event.
  if (revision !== undefined && update.revision <= revision) return
  const turn = applyTurnUpdate(transportTurns.get(id), revision, update)
  if (turn) {
    transportTurns.set(id, turn)
    revisions.set(id, update.revision)
    onTurn(turn)
    return
  }
  refreshTransport()
}

function refreshTransport() {
  cancelRecoveryRetry()
  recovering = true
  recoveryRequired = true
  requestSnapshot(++recoveryGeneration, 0)
}

function requestSnapshot(generation: number, attempt: number) {
  if (generation !== recoveryGeneration) return
  void gui
    .getChat()
    .then((snapshot) => {
      // The page's first word of it, on load; after that main sends each change.
      if (snapshot.seen !== undefined && !seenReceived) setSeen(snapshot.seen)
      if (!loaded) {
        loaded = true
        if (snapshot.unsent) restoreUnsent(snapshot.unsent)
      }
      applyInOrder(() => {
        if (generation !== recoveryGeneration) return
        applySnapshot(snapshot)
        if (snapshot.float && !floatReceived) useChat.setState({ float: snapshot.float })
        recovering = false
        recoveryRequired = false
        if (useChat.getState().notice === RECOVERY_FAILURE_NOTICE) setNotice(null)
        if (recoveryMeta) onMeta(recoveryMeta)
        recoveryMeta = null
        const queued = recoveryUpdates
        recoveryUpdates = []
        for (const next of queued) onTurnUpdate(next)
      })
    })
    .catch(() => {
      if (generation !== recoveryGeneration) return
      const delay = RECOVERY_DELAYS_MS[attempt]
      if (delay !== undefined) {
        recoveryRetry = setTimeout(() => {
          recoveryRetry = null
          requestSnapshot(generation, attempt + 1)
        }, delay)
        return
      }
      recovering = false
      setNotice(RECOVERY_FAILURE_NOTICE)
    })
}

export function connectChat() {
  recovering = true
  loaded = false
  const offs = [
    gui.onChatMeta((meta) => {
      flushUnseen()
      if (recovering || recoveryRequired) recoveryMeta = meta
      else onMeta(meta)
    }),
    gui.onChatTurn(receiveTurnUpdate),
    gui.onChatReset(onReset),
    // Here rather than in the composer, which isn't mounted while the panel is a bubble.
    gui.onChatAttach(attachFromMain),
    gui.onRecordingAttach((clip) => {
      if (useChat.getState().recordings.length >= 3) {
        setNotice('Up to 3 recordings per message.')
        void gui.discardRecording(clip.id)
      } else useChat.setState(({ recordings }) => ({ recordings: [...recordings, clip] }))
    }),
    gui.onRecordingUpdate(updateRecording),
    gui.onChatFloat((float) => {
      floatReceived = true
      applyInOrder(() => useChat.setState({ float }))
    }),
    gui.onChatSeen((seen) => {
      seenReceived = true
      setSeen(seen)
    }),
    // Picks and markers follow each other (`syncPicks`), whichever changed.
    useChat.subscribe((state, previous) => {
      if (
        state.draft.doc !== previous.draft.doc ||
        state.meta?.selection !== previous.meta?.selection
      )
        queueSyncPicks()
    }),
    useChat.subscribe(keepUnsent),
    gui.onCommand((command) => {
      if (command === 'chooseModel') chooseModel()
      else if (command === 'newChat' && useChat.getState().meta)
        useChat.setState({ askNewChat: true })
    }),
  ]
  const hasWindowEvents =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function'
  if (hasWindowEvents) {
    window.addEventListener('pagehide', flushUnsent)
    window.addEventListener('beforeunload', flushUnsent)
    // The keyboard went elsewhere: a click on the tab's × or Restart to Update comes next.
    window.addEventListener('blur', flushUnsent)
    window.addEventListener('keydown', flushBeforeShortcut, true)
  }
  refreshTransport()
  return () => {
    flushUnsent()
    if (hasWindowEvents) {
      window.removeEventListener('pagehide', flushUnsent)
      window.removeEventListener('beforeunload', flushUnsent)
      window.removeEventListener('blur', flushUnsent)
      window.removeEventListener('keydown', flushBeforeShortcut, true)
    }
    dropUnseen()
    recoveryGeneration++
    cancelRecoveryRetry()
    recovering = false
    recoveryRequired = false
    recoveryUpdates = []
    recoveryMeta = null
    for (const off of offs) off()
  }
}
