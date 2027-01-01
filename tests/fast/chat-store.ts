import assert from 'node:assert/strict'
import { type ChatTurnUpdate, TurnPublisher } from '../../src/shared/chat-transport'
import { wordlessPrompt } from '../../src/shared/image-refs'
import type {
  ChatMeta,
  ChatSnapshot,
  QueuedMessage,
  Turn,
  UnsentPart,
} from '../../src/shared/types'

const listeners = new Map<string, (value: never) => void>()
const requests: { resolve: (snapshot: ChatSnapshot) => void; reject: (error: Error) => void }[] = []
/** The message being written, as main holds it. */
const unsent: NonNullable<ChatSnapshot['unsent']> = {}
let keepUnsentCalls = 0
/** How often main heard that a message is being typed. */
let draftsTyped = 0
/** Where each file is on disk; one that isn't there has no path. */
const filePaths = new Map<File, string>()
let acceptFeedback = false
const gui = new Proxy(
  {},
  {
    get(_target, name: string) {
      if (name === 'sendFeedback') return async () => acceptFeedback
      if (name === 'getChat')
        return () =>
          new Promise<ChatSnapshot>((resolve, reject) => requests.push({ resolve, reject }))
      if (name === 'filePathOf') return (file: File) => filePaths.get(file) ?? ''
      if (name === 'keepUnsent')
        return (part: UnsentPart, json: string) => {
          keepUnsentCalls++
          unsent[part] = json
        }
      if (name === 'draftTyped') return () => draftsTyped++
      if (name.startsWith('on'))
        return (listener: (value: never) => void) => {
          listeners.set(name, listener)
          return () => listeners.delete(name)
        }
      return () => Promise.resolve()
    },
  },
)
const media = { matches: true }
/** The page's `data-unseen`: what stops its spinners while nobody can see it. */
let unseen = false
Object.assign(globalThis, {
  window: { gui },
  HTMLElement: class {},
  document: {
    visibilityState: 'hidden',
    querySelector: () => null,
    addEventListener: () => {},
    documentElement: {
      toggleAttribute: (_name: string, on: boolean) => {
        unseen = on
      },
    },
  },
  matchMedia: () => media,
})
const { connectChat, typeDraft, useChat } = await import('../../src/renderer/src/chat/store')
const meta = { queue: [], selection: [], docked: true } as unknown as ChatMeta
const turn: Turn = {
  id: 'turn',
  index: 0,
  prompt: 'Build',
  context: [],
  items: [],
  status: 'running',
  error: null,
  startedAt: 1,
  endedAt: null,
  changes: null,
  reverted: false,
}
const publisher = new TurnPublisher()
function emit(name: string, value: ChatTurnUpdate | ChatSnapshot | ChatMeta | boolean) {
  const listener = listeners.get(name)
  assert.ok(listener)
  listener(value as never)
}
function update() {
  const message = publisher.update(turn)
  emit('onChatTurn', structuredClone(message))
  return message
}
const disconnect = connectChat()
// Updates arriving before the initial snapshot resolves must survive its application.
const initial = publisher.update(turn)
// A page that loads out of sight (its tab in the background) starts at rest.
assert.equal(useChat.getState().seen, true)
requests.shift()?.resolve({
  meta,
  turns: [structuredClone(turn)],
  revisions: publisher.revisions(),
  seen: false,
})
turn.items.push({ id: 'text', kind: 'text', text: 'hello' })
const added = update()
emit('onChatMeta', { ...meta, error: 'Newer metadata' })
await Promise.resolve()
assert.equal(useChat.getState().meta?.error, 'Newer metadata')
assert.deepEqual(useChat.getState().turnsById.turn, turn)
assert.deepEqual([useChat.getState().seen, unseen], [false, true])
// Main says it's in sight; a snapshot asked for earlier can't put it back to rest.
emit('onChatSeen', true)
assert.deepEqual([useChat.getState().seen, unseen], [true, false])
const ids = useChat.getState().turnIds
// Duplicates and old events must not replay append operations.
emit('onChatTurn', added)
emit('onChatTurn', initial)
assert.deepEqual(useChat.getState().turnsById.turn, turn)
assert.equal(useChat.getState().turnIds, ids)
// A dropped update requests recovery; a later update queues behind its snapshot.
turn.items[0] = { id: 'text', kind: 'text', text: 'hello dropped' }
publisher.update(turn)
turn.items[0] = { id: 'text', kind: 'text', text: 'hello dropped recover' }
update()
assert.equal(requests.length, 1)
const recovery = requests.shift()
assert.ok(recovery)
const snapshot = {
  meta,
  turns: [structuredClone(turn)],
  revisions: publisher.revisions(),
  seen: false,
}
turn.items[0] = { id: 'text', kind: 'text', text: 'hello dropped recover late' }
update()
recovery.resolve(snapshot)
await Promise.resolve()
assert.deepEqual(useChat.getState().turnsById.turn, turn)
assert.deepEqual([useChat.getState().seen, unseen], [true, false])
// A reset supersedes an inflight recovery response, including the old transcript.
publisher.update(turn)
update()
const staleRecovery = requests.shift()
assert.ok(staleRecovery)
emit('onChatReset', { meta, turns: [], revisions: {} })
staleRecovery.resolve(snapshot)
await Promise.resolve()
assert.deepEqual(useChat.getState().turnIds, [])
publisher.clear()
update()
assert.deepEqual(useChat.getState().turnsById.turn, turn)
// Undo/finish can update older rows without replacing the ID list or another row.
turn.status = 'done'
turn.reverted = true
turn.endedAt = 2
turn.changes = [{ path: 'app.ts', status: 'modified', additions: 1, deletions: 0 }]
update()
assert.deepEqual(useChat.getState().turnsById.turn, turn)
// Two resets queued behind a view transition: only the newest snapshot may drain updates.
const { transition } = await import('../../src/renderer/src/chat/transitions')
let applyTransition: (() => void) | undefined
media.matches = false
Object.assign(document, {
  visibilityState: 'visible',
  querySelector: () => ({ focus: () => {} }),
  startViewTransition: (apply: () => void) => {
    applyTransition = apply
    // Skipped, as Chromium skips one (a hidden page, another transition): not a failure.
    const skipped = new Error('Transition was skipped')
    skipped.name = 'AbortError'
    return {
      ready: Promise.reject(skipped),
      updateCallbackDone: Promise.resolve(),
      finished: Promise.resolve(),
      skipTransition: () => {},
    }
  },
})
transition(() => {}, [{ name: 'test', from: () => null, to: () => null, enters: true }])
emit('onChatReset', { meta, turns: [], revisions: {} })
publisher.clear()
const resetInitial = publisher.update(turn)
emit('onChatReset', { meta, turns: [structuredClone(turn)], revisions: publisher.revisions() })
turn.error = 'After second reset'
update()
emit('onChatMeta', { ...meta, error: 'Metadata after second reset' })
assert.ok(applyTransition)
applyTransition()
assert.deepEqual(useChat.getState().turnsById.turn, turn)
assert.equal(useChat.getState().meta?.error, 'Metadata after second reset')
emit('onChatTurn', resetInitial)
assert.deepEqual(useChat.getState().turnsById.turn, turn)
// A message rising as the floating chat grows from its message box starts once the view has
// grown: a page resized after that drops the transition. If it never grows, nothing moves.
await Promise.resolve()
const resized = new Set<() => void>()
Object.assign(globalThis, { innerHeight: 150 })
Object.assign(window, {
  addEventListener: (_type: string, listener: () => void) => resized.add(listener),
  removeEventListener: (_type: string, listener: () => void) => resized.delete(listener),
})
const rise = (apply: () => void) =>
  transition(apply, [{ name: 'test', from: () => null, to: () => null, enters: true }], [], 500)
let started: (() => void) | undefined
const { startViewTransition } = document
Object.assign(document, {
  startViewTransition: (apply: () => void) => {
    started = apply
    const done = Promise.resolve()
    return { ready: done, updateCallbackDone: done, finished: done, skipTransition: () => {} }
  },
})
const viewGrowsTo = (height: number) => {
  Object.assign(globalThis, { innerHeight: height })
  for (const listener of [...resized]) listener()
  const apply = started
  started = undefined
  apply?.()
  return apply !== undefined
}
let risen = 0
rise(() => risen++)
assert.equal(viewGrowsTo(175), false)
assert.equal(viewGrowsTo(556), true)
assert.deepEqual([risen, resized.size], [1, 0])
await Promise.resolve()
Object.assign(globalThis, { innerHeight: 150 })
rise(() => risen++)
assert.equal(risen, 1)
await new Promise((resolve) => setTimeout(resolve, 350))
assert.equal(viewGrowsTo(556), false)
assert.deepEqual([risen, resized.size], [2, 0])
await Promise.resolve()
Object.assign(document, { startViewTransition })
// A transient failure recovers the final buffered event even when no new events arrive.
media.matches = true
publisher.update(turn)
update()
const failed = requests.shift()
assert.ok(failed)
turn.error = 'Final state with no future updates'
update()
emit('onChatMeta', { ...meta, error: 'Final buffered metadata' })
failed.reject(new Error('Temporary failure'))
await new Promise((resolve) => setTimeout(resolve, 280))
const retried = requests.shift()
assert.ok(retried)
retried.resolve({ meta, turns: [structuredClone(turn)], revisions: publisher.revisions() })
await Promise.resolve()
assert.deepEqual(useChat.getState().turnsById.turn, turn)
assert.equal(useChat.getState().meta?.error, 'Final buffered metadata')
// Queued messages edited or rearranged land in place; one sent from the middle of the
// queue leaves it as its turn arrives, and the rest keep waiting.
const waiting = (id: string, prompt: string) => ({ id, prompt, context: [], attachments: [] })
const firstWaiting = waiting('q1', 'First waiting')
const secondWaiting = waiting('q2', 'Second waiting')
const thirdWaiting = waiting('q3', 'Third waiting')
const withQueue = (queue: ChatMeta['queue']) => ({ ...meta, queue, error: null })
const queueIds = () => useChat.getState().meta?.queue.map((item) => item.id)
emit('onChatMeta', withQueue([firstWaiting, secondWaiting, thirdWaiting]))
assert.deepEqual(queueIds(), ['q1', 'q2', 'q3'])
const secondEdited = waiting('q2', 'Second, edited')
emit('onChatMeta', withQueue([firstWaiting, secondEdited, thirdWaiting]))
assert.equal(useChat.getState().meta?.queue[1]?.prompt, 'Second, edited')
emit('onChatMeta', withQueue([firstWaiting, thirdWaiting, secondEdited]))
assert.deepEqual(queueIds(), ['q1', 'q3', 'q2'])
emit('onChatMeta', withQueue([firstWaiting, secondEdited]))
const middle: Turn = {
  id: 'middle',
  index: 1,
  prompt: 'Third waiting',
  context: [],
  items: [],
  status: 'running',
  error: null,
  startedAt: 3,
  endedAt: null,
  changes: null,
  reverted: false,
}
emit('onChatTurn', structuredClone(publisher.update(middle)))
assert.deepEqual(queueIds(), ['q1', 'q2'])
assert.deepEqual(useChat.getState().turnsById.middle, middle)
// Permanent failures stop after three attempts, and reset/disconnect cancel pending retries.
publisher.update(turn)
update()
const permanent = requests.shift()
assert.ok(permanent)
permanent.reject(new Error('Permanent failure'))
await new Promise((resolve) => setTimeout(resolve, 280))
const second = requests.shift()
assert.ok(second)
second.reject(new Error('Permanent failure'))
await new Promise((resolve) => setTimeout(resolve, 780))
const third = requests.shift()
assert.ok(third)
third.reject(new Error('Permanent failure'))
await new Promise((resolve) => setTimeout(resolve, 280))
assert.equal(requests.length, 0)
assert.match(useChat.getState().notice ?? '', /after three attempts/)
update()
const resetRetry = requests.shift()
assert.ok(resetRetry)
resetRetry.reject(new Error('Temporary failure'))
await Promise.resolve()
await Promise.resolve()
emit('onChatReset', { meta, turns: [structuredClone(turn)], revisions: publisher.revisions() })
await new Promise((resolve) => setTimeout(resolve, 280))
assert.equal(requests.length, 0)
publisher.update(turn)
update()
const disconnectRetry = requests.shift()
assert.ok(disconnectRetry)
disconnectRetry.reject(new Error('Temporary failure'))
await Promise.resolve()
await Promise.resolve()
// A narrated clip's transcript becomes the message while nothing is written, even with an
// image attached (its piece isn't writing): the words go after the piece.
const { serializeDraft } = await import('../../src/renderer/src/chat/draft')
const say = (name: string, value: unknown) => listeners.get(name)?.(value as never)
say('onChatAttach', { name: 'shot.png', mimeType: 'image/png', data: 'AAAA', thumbnail: 'data:,' })
say('onRecordingAttach', { id: 'clip', narration: { status: 'transcribing' } })
say('onRecordingUpdate', { id: 'clip', narration: { status: 'done', text: 'make it blue' } })
assert.equal(serializeDraft(useChat.getState().draft.doc).text, '[Image 1] make it blue')
// Once something is written, a later transcript leaves it alone.
say('onRecordingUpdate', { id: 'clip', narration: { status: 'done', text: 'other words' } })
assert.equal(serializeDraft(useChat.getState().draft.doc).text, '[Image 1] make it blue')
// The page loads again (it froze or crashed): the message is as it was, its pick, picture and
// clip in place.
const { applyDraft, leaveQueued, noteSend, sendFeedback, setFollowUp, settleSend } = await import(
  '../../src/renderer/src/chat/store'
)
const { createDraft, draftText } = await import('../../src/renderer/src/chat/draft')
const picked = { ...meta, queue: [], selection: [{ id: 'pick' }] } as unknown as ChatMeta
emit('onChatReset', { meta: picked, turns: [], revisions: {} })
await new Promise((resolve) => setTimeout(resolve, 10))
applyDraft(useChat.getState().draft.tr.insertText('but bigger'))
setFollowUp('turn')
useChat.setState(({ attachments }) => ({
  attachments: attachments.map((image) => ({ ...image, asset: new Blob(['full']) })),
}))
const message = () => {
  const { draft, attachments, recordings, followUp } = useChat.getState()
  const images = attachments.map(({ name, data, asset }) => ({ name, data, asset }))
  return { ...serializeDraft(draft.doc), images, clips: recordings.map(({ id }) => id), followUp }
}
const written = message()
assert.equal(written.text, '[Image 1] make it blue [Selection 1] but bigger')
disconnect()
requests.length = 0
const empty = { attachments: [], recordings: [], followUp: null }
useChat.setState({ meta: null, draft: createDraft(), ...empty })
const disconnectAgain = connectChat()
requests.shift()?.resolve({ meta: picked, turns: [], revisions: {}, unsent })
await new Promise((resolve) => setTimeout(resolve, 10))
assert.deepEqual(message(), {
  ...written,
  // A canvas image's full copy, a Blob, isn't kept; the image is.
  images: [{ name: 'shot.png', data: 'AAAA', asset: undefined }],
})
// Only as the page loads: later snapshots don't bring back what has been cleared since.
useChat.setState({ draft: createDraft(), ...empty })
publisher.update(turn)
update()
requests.shift()?.resolve({ meta, turns: [], revisions: {}, unsent: { draft: unsent.draft } })
await new Promise((resolve) => setTimeout(resolve, 10))
assert.equal(message().text, '')

// A rejected terminal send keeps the draft, as does typing while a successful one is in flight.
emit('onChatMeta', picked)
await Promise.resolve()
applyDraft(useChat.getState().draft.tr.insertText('smaller'))
const beforeSend = useChat.getState().draft
assert.equal(await sendFeedback('expired', beforeSend), false)
assert.equal(message().text, '[Selection 1] smaller')
acceptFeedback = true
const sendingFeedback = sendFeedback('waiting', beforeSend)
applyDraft(useChat.getState().draft.tr.insertText(' please'))
emit('onChatMeta', meta)
assert.equal(await sendingFeedback, true)
await Promise.resolve()
assert.equal(message().text, 'smaller please')
useChat.setState({ draft: createDraft() })

// Stopping a reply restores its prompt text into an empty composer without orphan pick/image refs,
// never overwrites an existing draft or follow-up, and ignores turns Gui cancelled on its own.
const makeRunning = (id: string, index: number, prompt: string, extra?: Partial<Turn>): Turn => ({
  id,
  index,
  prompt,
  context: [],
  items: [],
  status: 'running',
  startedAt: 1,
  endedAt: null,
  error: null,
  changes: null,
  reverted: false,
  ...extra,
})
const publishTurn = (next: Turn) => emit('onChatTurn', structuredClone(publisher.update(next)))

const stopped = makeRunning('stop-1', 1, '[Selection 1] make the button blue [Image 1]', {
  context: [{ selector: 'button', label: 'Button', url: 'http://localhost/' } as never],
  attachments: [{ name: 'shot.png', thumbnail: 'data:,' }],
})
publishTurn(stopped)
publishTurn({ ...stopped, status: 'cancelled', stoppedByUser: true })
assert.equal(message().text, 'make the button blue')

// The files in it come back as files.
useChat.setState({ draft: createDraft(), ...empty })
const link = '[@a b.pdf](</tmp/a b.pdf>)'
const withFile = makeRunning('stop-file', 2, `Read ${link} by [Image 1]`, {
  attachments: [{ name: 'shot.png', thumbnail: 'data:,' }],
})
publishTurn(withFile)
publishTurn({ ...withFile, status: 'cancelled', stoppedByUser: true })
assert.equal(message().text, `Read ${link} by`)
assert.deepEqual(message().order.file, ['/tmp/a b.pdf'])

// Existing draft is preserved when another turn stops.
useChat.setState({ draft: createDraft('make the button blue') })
const stopped2 = makeRunning('stop-2', 2, 'other prompt')
publishTurn(stopped2)
publishTurn({ ...stopped2, status: 'cancelled', stoppedByUser: true })
assert.equal(message().text, 'make the button blue')

// Active follow-up is preserved too.
useChat.setState({ draft: createDraft(), ...empty, followUp: 'earlier-turn' })
const stopped3 = makeRunning('stop-3', 3, 'do not clobber follow-up')
publishTurn(stopped3)
publishTurn({ ...stopped3, status: 'cancelled', stoppedByUser: true })
assert.equal(message().text, '')

// Cancelling without stoppedByUser (e.g. starting a new chat) leaves the box empty.
useChat.setState({ draft: createDraft(), ...empty })
const swapped = makeRunning('stop-4', 4, 'cleared by new chat')
publishTurn(swapped)
publishTurn({ ...swapped, status: 'cancelled' })
assert.equal(message().text, '')

// Images or a recording sent without words went with Gui's own, which stay out of the box.
const shot = { name: 'shot.png', thumbnail: 'data:,' }
const wordless: [string, Partial<Turn>][] = [
  [wordlessPrompt(1, 0), { attachments: [shot] }],
  [wordlessPrompt(2, 0), { attachments: [shot, shot] }],
  [wordlessPrompt(0, 1), { recordings: [{ id: 'clip' } as never] }],
]
for (const [i, [prompt, extra]] of wordless.entries()) {
  const alone = makeRunning(`stop-alone-${i}`, 5 + i, prompt, extra)
  publishTurn(alone)
  publishTurn({ ...alone, status: 'cancelled', stoppedByUser: true })
  assert.equal(message().text, '')
}

// A stop that comes while the message still rises out of the box puts it back all the same:
// the box empties with the rise, then has the words again.
const box = {
  focus: () => {},
  closest: () => null,
  style: { setProperty: () => {}, removeProperty: () => {} },
  getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 20, right: 20, width: 20, height: 20 }),
}
Object.assign(globalThis, {
  innerWidth: 100,
  innerHeight: 100,
  CSS: { escape: (text: string) => text },
})
Object.assign(document, { querySelector: () => box })
media.matches = false
const quick = makeRunning('stop-quick', 8, 'Compare [Image 1]', { attachments: [shot] })
applyDraft(useChat.getState().draft.tr.insertText('Compare [Image 1]'))
noteSend('Compare [Image 1]', [])
publishTurn(quick)
settleSend(true, 'Compare [Image 1]', [])
publishTurn({ ...quick, status: 'cancelled', stoppedByUser: true })
// The rise has begun and holds both updates.
assert.equal(useChat.getState().turnsById['stop-quick'], undefined)
applyTransition()
assert.equal(useChat.getState().turnsById['stop-quick']?.status, 'cancelled')
assert.equal(message().text, 'Compare')
media.matches = true

// Typed on before the box has cleared, what went out leaves it and the new words stay: the box
// kept both, and the next Return sent the message a second time.
const write = (text: string) => applyDraft(useChat.getState().draft.tr.insertText(text))
const sendAndType = (id: string, index: number, typed: () => void) => {
  useChat.setState({ draft: createDraft(), ...empty })
  write('Make it blue')
  noteSend('Make it blue', [])
  typed()
  publishTurn(makeRunning(id, index, 'Make it blue'))
}
sendAndType('typed-on', 9, () => write('Now'))
assert.equal(message().text, 'Now')
write('!')
assert.equal(message().text, 'Now!')
// Main's answer comes after: whatever is written by then is new, though it begins the same.
sendAndType('typed-after', 10, () => {})
assert.equal(message().text, '')
write('Make it blue again')
settleSend(true, 'Make it blue', [])
assert.equal(message().text, 'Make it blue again')
// Changed any other way, it's all kept.
sendAndType('changed', 11, () => applyDraft(useChat.getState().draft.tr.insertText('Please ', 1)))
assert.equal(message().text, 'Please Make it blue')

// The box takes the keyboard with it, but not from a waiting message they turned to while the
// agent was stopping: what they typed on in there would go into the box.
let boxFocused = 0
box.focus = () => boxFocused++
const stopWith = (id: string, activeElement: unknown) => {
  useChat.setState({ draft: createDraft(), ...empty })
  Object.assign(document, { activeElement })
  const stopping = makeRunning(id, 9, 'Try again')
  publishTurn(stopping)
  publishTurn({ ...stopping, status: 'cancelled', stoppedByUser: true })
  assert.equal(message().text, 'Try again')
}
stopWith('stop-elsewhere', { closest: () => null })
assert.equal(boxFocused, 1)
// Nor from the model picker's search or the archive.
for (const place of ['[data-queue-item]', '[role="dialog"]'])
  stopWith(`stop-${place}`, {
    closest: (selector: string) => (selector.split(', ').includes(place) ? box : null),
  })
assert.equal(boxFocused, 1)

// A waiting message goes out by itself while it's being edited: the edit goes on in the box, caret
// and last space where they were, without the labels of what went out with it.
const edited = (prompt: string, attachments: unknown[] = []) =>
  ({ id: 'waiting', prompt, attachments, context: [] }) as unknown as QueuedMessage
const leaves = (item: QueuedMessage, value: string | null, selectionEnd = value?.length ?? 0) => {
  boxFocused = 0
  leaveQueued(item, value === null ? null : { value, selectionEnd })
  return boxFocused
}
useChat.setState({ draft: createDraft(), ...empty })
assert.equal(leaves(edited('Make it'), 'Make it dark '), 1)
applyDraft(useChat.getState().draft.tr.insertText('blue'))
assert.equal(message().text, 'Make it dark blue')
// Beside something else written there it would go out with that: the box keeps what it has.
assert.equal(leaves(edited('Make it'), 'Make it dark'), 0)
assert.equal(message().text, 'Make it dark blue')
for (const held of ['attachments', 'recordings', 'followUp'] as const) {
  useChat.setState({ draft: createDraft(), ...empty, [held]: [shot] as never })
  assert.equal(leaves(edited('Make it'), 'Make it dark'), 0)
  assert.equal(message().text, '')
}
useChat.setState({ draft: createDraft(), ...empty })
applyDraft(useChat.getState().draft.tr.insertText('Make it dark blue'))
// Not being edited, only the keyboard comes.
assert.equal(leaves(edited('Make it'), null), 1)
assert.equal(message().text, 'Make it dark blue')
useChat.setState({ draft: createDraft(), ...empty })
// Nothing changed yet: all of it went out, so the box doesn't get it a second time.
assert.equal(leaves(edited('Make it'), 'Make it'), 1)
assert.equal(message().text, '')
// Its row only drawn anew, the message still waiting: nothing moves.
useChat.setState({ meta: withQueue([edited('Make it')]) })
assert.equal(leaves(edited('Make it'), 'Make it dark'), 0)
assert.equal(leaves(edited('Make it'), null), 0)
assert.equal(message().text, '')
useChat.setState({ meta: withQueue([]) })
leaves(edited('Like [Image 1] here', [shot]), 'Like [Image 1] right here', 20)
applyDraft(useChat.getState().draft.tr.insertText('!'))
assert.equal(message().text, 'Like right! here')
useChat.setState({ draft: createDraft(), ...empty })
leaves(edited('Read [@a.md](</tmp/a.md>)'), 'Read [@a.md] now')
assert.equal(message().text, 'Read [@a.md](</tmp/a.md>) now')

disconnectAgain()
await new Promise((resolve) => setTimeout(resolve, 280))
assert.equal(requests.length, 0)
// Rapid typing coalesces keepUnsent IPC calls instead of sending on every keystroke, and flushes on disconnect.
const disconnectDebounce = connectChat()
requests.shift()?.resolve({ meta, turns: [], revisions: {} })
await new Promise((resolve) => setTimeout(resolve, 10))
keepUnsentCalls = 0
for (const ch of 'hello world') {
  applyDraft(useChat.getState().draft.tr.insertText(ch))
}
assert.equal(keepUnsentCalls, 0)
await new Promise((resolve) => setTimeout(resolve, 280))
assert.equal(keepUnsentCalls, 1)
keepUnsentCalls = 0
applyDraft(useChat.getState().draft.tr.insertText('!'))
assert.equal(keepUnsentCalls, 0)
disconnectDebounce()
assert.equal(keepUnsentCalls, 1)

// Typing on without a pause, main still hears of it about once a second.
const pressed = new Map<string, (event: { key: string }) => void>()
Object.assign(window, {
  addEventListener: (name: string, listener: (event: { key: string }) => void) =>
    pressed.set(name, listener),
  removeEventListener: (name: string) => pressed.delete(name),
})
useChat.setState({ draft: createDraft(), ...empty })
const disconnectBox = connectChat()
requests.shift()?.resolve({ meta, turns: [], revisions: {} })
await new Promise((resolve) => setTimeout(resolve, 10))
keepUnsentCalls = 0
const typingSince = performance.now()
while (performance.now() - typingSince < 1500) {
  applyDraft(useChat.getState().draft.tr.insertText('k'))
  await new Promise((resolve) => setTimeout(resolve, 20))
}
const typedFor = (performance.now() - typingSince) / 1000
assert.ok(keepUnsentCalls >= 1, 'main heard nothing while they typed')
assert.ok(keepUnsentCalls <= typedFor * 4 + 1, `${keepUnsentCalls} messages in ${typedFor} s`)
// The ⌘ of ⌘Q or ⌘W sends what was typed just before it; a letter doesn't.
applyDraft(useChat.getState().draft.tr.insertText('!'))
keepUnsentCalls = 0
pressed.get('keydown')?.({ key: 'q' })
assert.equal(keepUnsentCalls, 0)
pressed.get('keydown')?.({ key: 'Meta' })
assert.equal(keepUnsentCalls, 1)
assert.ok(unsent.draft?.includes('!'))
// So does the box losing the keyboard, as to a click on the tab's ×.
applyDraft(useChat.getState().draft.tr.insertText('?'))
pressed.get('blur')?.({ key: '' })
assert.equal(keepUnsentCalls, 2)
assert.ok(unsent.draft?.includes('?'))

// A project opens in a page that's there already: its unsent message comes with the chat, with
// nothing to undo, and ⌘Z then undoes only what's typed after it.
const { undo } = await import('prosemirror-history')
const boxText = () => serializeDraft(useChat.getState().draft.doc).text
const undoBox = () => undo(useChat.getState().draft, applyDraft)
useChat.setState({ draft: createDraft(), ...empty })
const left = JSON.stringify(createDraft('Left here 👋').doc)
emit('onChatReset', { meta, turns: [], revisions: {}, unsent: { draft: left } })
assert.equal(boxText(), 'Left here 👋')
assert.equal(undoBox(), false)
applyDraft(useChat.getState().draft.tr.insertText('!'))
assert.equal(boxText(), 'Left here 👋!')
undoBox()
assert.equal(boxText(), 'Left here 👋')
// That project closed and its page stays: its message goes from the box, and main hears so at once.
useChat.setState({ followUp: 'turn' })
emit('onChatReset', { meta, turns: [], revisions: {}, unsent: null })
assert.equal(boxText(), '')
assert.equal(useChat.getState().followUp, null)
assert.equal(unsent.draft, JSON.stringify(createDraft().doc))
assert.equal(undoBox(), false)
useChat.setState({ draft: createDraft('Left here 👋') })
// New chat keeps the box, and a message never takes the place of one that's there.
emit('onChatReset', { meta, turns: [], revisions: {} })
assert.equal(boxText(), 'Left here 👋')
const older = JSON.stringify(createDraft('Older').doc)
emit('onChatReset', { meta, turns: [], revisions: {}, unsent: { draft: older } })
assert.equal(boxText(), 'Left here 👋')
useChat.setState({ draft: createDraft(), ...empty, followUp: 'earlier-turn' })
emit('onChatReset', { meta, turns: [], revisions: {}, unsent: { draft: older } })
assert.equal(boxText(), '')
disconnectBox()
assert.equal(pressed.size, 0)
Reflect.deleteProperty(window, 'addEventListener')

// Files go in as pieces that are their paths, each once; what can't is said.
const { attachFiles } = await import('../../src/renderer/src/chat/store')
const { MAX_FILES, MAX_IMAGES } = await import('../../src/shared/bounded')
const fileAt = (path: string, type = '') => {
  const file = new File(['x'], path.split('/').at(-1) ?? '', { type })
  filePaths.set(file, path)
  return file
}
const files = () => serializeDraft(useChat.getState().draft.doc).order.file
const notice = () => useChat.getState().notice
requests.length = 0
const disconnectFiles = connectChat()
requests.shift()?.resolve({ meta, turns: [], revisions: {} })
await new Promise((resolve) => setTimeout(resolve, 10))
useChat.setState({ draft: createDraft(), ...empty })
const site = fileAt('/tmp/Site')
await attachFiles([fileAt('/tmp/a.pdf'), site, fileAt('/tmp/a.pdf')], false, new Set([site]))
await attachFiles([fileAt('/tmp/a.pdf')], false)
assert.deepEqual(files(), ['/tmp/a.pdf', '/tmp/Site/'])
assert.equal(notice(), null)
await attachFiles([new File(['x'], 'from the web.pdf')], false)
assert.equal(notice(), 'Couldn’t attach from the web.pdf.')
await attachFiles([fileAt('/tmp/a<b.pdf')], false)
assert.equal(notice(), 'Couldn’t attach a<b.pdf.')
// An image that can't be read (nothing here can read one) goes in as a file when it's on disk.
await attachFiles([fileAt('/tmp/photo.heic', 'image/heic')], false)
assert.deepEqual(files(), ['/tmp/a.pdf', '/tmp/Site/', '/tmp/photo.heic'])
assert.equal(notice(), null)
await attachFiles([new File(['x'], 'pasted.heic', { type: 'image/heic' })], false)
assert.equal(notice(), 'Couldn’t read pasted.heic. Try a PNG or JPEG.')
await attachFiles(
  Array.from({ length: MAX_FILES }, (_, i) => fileAt(`/tmp/${i}.txt`)),
  false,
)
assert.equal(files().length, MAX_FILES)
assert.equal(notice(), `Up to ${MAX_FILES} files or folders per message.`)

// Loaded again, the page still has them.
const beforeReload = files()
disconnectFiles()
useChat.setState({ draft: createDraft() })
requests.length = 0
const disconnectReload = connectChat()
requests.shift()?.resolve({ meta, turns: [], revisions: {}, unsent: { draft: unsent.draft } })
await new Promise((resolve) => setTimeout(resolve, 10))
assert.deepEqual(files(), beforeReload)

// An image from main counts the ones still loading.
useChat.setState({
  attachments: Array.from({ length: MAX_IMAGES - 1 }, (_, i) => ({
    id: `img-${i}`,
    name: `img-${i}.png`,
    mimeType: 'image/png' as const,
    data: 'AAAA',
    thumbnail: 'data:,',
  })),
  pendingImages: 1,
  notice: null,
})
say('onChatAttach', { name: 'late.png', mimeType: 'image/png', data: 'AAAA', thumbnail: 'data:,' })
assert.equal(useChat.getState().attachments.length, MAX_IMAGES - 1)
assert.equal(notice(), `Up to ${MAX_IMAGES} images per message.`)
disconnectReload()

// Main hears that a message is being typed, at most once a second; what's put there otherwise
// isn't typed.
const restored = { draft: JSON.stringify(createDraft('Brought back').doc) }
useChat.setState({ draft: createDraft(), attachments: [], pendingImages: 0 })
requests.length = 0
const disconnectTyping = connectChat()
requests.shift()?.resolve({ meta, turns: [], revisions: {}, unsent: restored })
await new Promise((resolve) => setTimeout(resolve, 10))
const type = (text: string) => {
  const { draft } = useChat.getState()
  typeDraft(draft.tr.insertText(text, draft.selection.from, draft.selection.to))
}
const clear = () => {
  const { draft } = useChat.getState()
  typeDraft(draft.tr.delete(0, draft.doc.content.size))
}
assert.equal(draftText(useChat.getState().draft.doc), 'Brought back')
assert.equal(draftsTyped, 0)
// Moving the caret changes nothing in it.
typeDraft(useChat.getState().draft.tr.setMeta('moved', true))
assert.equal(draftsTyped, 0)
const realNow = performance.now
// A whole number: 900 and 100 added to a fraction can come out a hair under 1000.
let now = Math.ceil(realNow.call(performance))
performance.now = () => now
type('!')
now += 900
type('!')
assert.equal(draftsTyped, 1)
now += 100
type('!')
assert.equal(draftsTyped, 2)
// Emptied, and with spaces only, it isn't; the next words are heard at once.
clear()
type('  ')
assert.equal(draftsTyped, 2)
type('M')
assert.equal(draftsTyped, 3)
performance.now = realNow
clear()
disconnectTyping()

// Text streaming into a chat nobody can see goes in together; everything else at once, in order.
requests.length = 0
const disconnectUnseen = connectChat()
publisher.clear()
const reply = makeRunning('unseen', 0, 'Write')
reply.items.push({ id: 'words', kind: 'text', text: '' })
const other = makeRunning('unseen-2', 1, 'Write more')
other.items.push({ id: 'thinking', kind: 'thought', text: '' })
const publishBoth = () => {
  publisher.clear()
  publisher.update(reply)
  publisher.update(other)
  return { meta, turns: structuredClone([reply, other]), revisions: publisher.revisions() }
}
requests.shift()?.resolve({ ...publishBoth(), seen: false })
await new Promise((resolve) => setTimeout(resolve, 10))
emit('onChatSeen', false)
let writes = 0
const stopCounting = useChat.subscribe((state, previous) => {
  if (state.turns !== previous.turns) writes++
})
/** What the page's chat is `writes` after; `shown` false while its text still waits. */
const expectWrites = (count: number, shown = true) => {
  assert.equal(writes, count)
  const { turnsById } = useChat.getState()
  const same = [reply, other].every(
    (next) => JSON.stringify(turnsById[next.id]) === JSON.stringify(next),
  )
  assert.equal(same, shown)
  writes = 0
}
let word = 0
const stream = (next: Turn, count: number) => {
  for (let i = 0; i < count; i++) {
    const [item] = next.items
    assert.ok(item?.kind === 'text' || item?.kind === 'thought')
    item.text += `${word++} `
    emit('onChatTurn', structuredClone(publisher.update(next)))
  }
}
stream(reply, 5)
stream(other, 5)
expectWrites(0, false)
// In sight again: all there before the page is drawn, and each update as it comes from then on.
let turnsAsSeen: string | undefined
const stopWatching = useChat.subscribe((state, previous) => {
  if (state.seen && !previous.seen) turnsAsSeen = JSON.stringify(state.turns)
})
emit('onChatSeen', true)
stopWatching()
assert.equal(turnsAsSeen, JSON.stringify([reply, other]))
expectWrites(10)
stream(reply, 3)
expectWrites(3)
// Nothing was left to go in twice.
await new Promise((resolve) => setTimeout(resolve, 1050))
expectWrites(0)
// With nobody looking, it still goes in every second, or sooner when much has come.
emit('onChatSeen', false)
stream(reply, 4)
expectWrites(0, false)
await new Promise((resolve) => setTimeout(resolve, 1050))
expectWrites(4)
stream(reply, 59)
expectWrites(0, false)
stream(reply, 1)
expectWrites(60)
// A step, the reply's end and news of the chat each come after the text before them.
stream(reply, 2)
reply.items.push({
  id: 'step',
  kind: 'tool',
  title: 'Read app.ts',
  toolKind: 'read',
  status: 'completed',
  locations: [],
  startedAt: 1,
  endedAt: 2,
} as never)
emit('onChatTurn', structuredClone(publisher.update(reply)))
expectWrites(3)
stream(reply, 2)
emit('onChatMeta', { ...meta, error: 'News' })
expectWrites(2)
stream(other, 2)
Object.assign(other, { status: 'done', endedAt: 2 })
emit('onChatTurn', structuredClone(publisher.update(other)))
expectWrites(3)
// An update that got lost among them: one snapshot is asked for, and later text waits for it.
stream(reply, 1)
publisher.update(Object.assign(reply, { items: [{ ...reply.items[0], text: 'lost' }] }))
stream(reply, 2)
assert.equal(requests.length, 0)
emit('onChatSeen', true)
assert.equal(requests.length, 1)
const lost = { meta, turns: structuredClone([reply, other]), revisions: publisher.revisions() }
emit('onChatSeen', false)
stream(reply, 2)
requests.shift()?.resolve(lost)
await new Promise((resolve) => setTimeout(resolve, 10))
// The one before the gap, the snapshot, and the two since.
expectWrites(4)
// One that fails is reported, and those after it still go in.
const reported: unknown[] = []
Object.assign(globalThis, { reportError: (error: unknown) => reported.push(error) })
stream(reply, 1)
const failing = useChat.subscribe(() => {
  failing()
  throw new Error('Could not draw')
})
stream(reply, 2)
emit('onChatSeen', true)
assert.equal(reported.length, 1)
expectWrites(3)
// Another chat, or the page let go: what waited for the old one is gone with it.
emit('onChatSeen', false)
stream(reply, 3)
emit('onChatReset', { meta, turns: [], revisions: {} })
await new Promise((resolve) => setTimeout(resolve, 1050))
assert.deepEqual(useChat.getState().turns, [])
assert.equal(requests.length, 0)
emit('onChatReset', publishBoth())
writes = 0
stream(reply, 3)
disconnectUnseen()
await new Promise((resolve) => setTimeout(resolve, 1050))
expectWrites(0, false)
assert.equal(requests.length, 0)
stopCounting()
console.log(
  'Chat store checks passed: initial race, duplicates, recovery, deferred reset, final-event retries, queue edit/reorder/send-from-middle, bounded failures, retry cancellation, a transcript beside an image, debounced unsent sync, an unsent message kept across a reload and put back when its project opens, attached files, the image limit with one still loading, stopped-reply prompt restoration, and text streamed out of sight.',
)
