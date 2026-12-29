import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Turn } from '../src/shared/types'
import { electronExecutable, waitFor } from './helpers/env'
import { standInsFile } from './helpers/session'
import { expect, test } from './helpers/test'

// Arabic, Hebrew and Persian read from the right, in the message box, in a sent message and in
// the agent's reply; English stays where it was. A stand-in ACP agent streams the reply.

const ASKED = 'غيّر لون الزر في src/App.tsx إلى الأزرق، ثم شغّل npm test.'
const REPLY =
  '`src/App.tsx` هو الملف.\n\n1. افتح `src/App.tsx`\n2. Then this\n3. احفظ\n\n- one\n- اثنان\n'

/** Speaks ACP on stdio: answers an English message in English, any other with REPLY, in small chunks. */
const AGENT_SCRIPT = String.raw`
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const prompt = async ({ sessionId, prompt }) => {
  const reply = JSON.stringify(prompt).includes('In English') ? 'One.\n\n1. Two\n' : ${JSON.stringify(REPLY)}
  for (let at = 0; at < reply.length; at += 3) {
    write({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(at, at + 3) } } } })
    await sleep(20)
  }
  return { stopReason: 'end_turn' }
}
const handle = ({ id, method, params }) => {
  if (id === undefined || method === undefined) return
  if (method === 'initialize') return write({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  if (method === 'session/new') return write({ id, result: { sessionId: 'right-1' } })
  if (method === 'session/prompt') return void prompt(params).then((result) => write({ id, result }))
  write({ id, error: { code: -32601, message: 'Method not found' } })
}
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
    const line = buffer.slice(0, end).trim()
    buffer = buffer.slice(end + 1)
    if (line) handle(JSON.parse(line))
  }
})
`

test('Arabic reads from the right as it is written, sent and answered; English stays', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  const script = join(session.fixture.base, 'right-agent.cjs')
  writeFileSync(script, AGENT_SCRIPT)
  const standIn = {
    command: electronExecutable(),
    args: [script],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  }
  writeFileSync(standInsFile(session.fixture), JSON.stringify({ muse: standIn }))
  await session.chrome.evaluate(() => window.gui.checkAgents())
  const ready = async () =>
    (await session.state()).agents.some((agent) => agent.id === 'muse' && agent.status === 'ready')
  await waitFor(ready, 'the stand-in to be checked')
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await session.chrome.evaluate(() => window.gui.setAgent('muse'))
  const selected = async () => (await session.chatSnapshot()).meta.agentId === 'muse'
  await waitFor(selected, 'the stand-in to be the chat agent')

  const { chat } = session
  await session.expandChat()
  const box = chat.locator('[data-composer]')
  await box.focus()
  /** How far each line's text is from the box's edges */
  const lines = () =>
    box.evaluate((field) => {
      const edge = field.getBoundingClientRect()
      return [...field.children].map((line) => {
        const range = document.createRange()
        range.selectNodeContents(line)
        const drawn = range.getBoundingClientRect()
        return { left: drawn.left - edge.left, right: edge.right - drawn.right }
      })
    })

  await chat.keyboard.insertText('Hi')
  const inset = (await lines())[0]?.left ?? 0
  expect(inset).toBeGreaterThan(4)
  await chat.keyboard.press('ControlOrMeta+a')
  await chat.keyboard.insertText('غيّر')
  // As clear of the right edge as English is of the left, not cut by it.
  await expect.poll(async () => (await lines())[0]?.right).toBeCloseTo(inset, 0)
  await chat.keyboard.press('ControlOrMeta+a')
  await chat.keyboard.insertText(ASKED)
  await chat.keyboard.press('Shift+Enter')
  await chat.keyboard.insertText('Then')
  await expect.poll(async () => (await lines())[1]?.left).toBeCloseTo(inset, 0)
  expect((await lines())[0]?.right).toBeCloseTo(inset, 0)

  // Every side the reply's first block is on while it streams: it starts with code, whose
  // letters don't count, so it waits where the message it answers reads.
  await chat.evaluate(() => {
    const sides: string[] = []
    Object.assign(window, { __sides: sides })
    const look = () => {
      const first = document.querySelector('[data-transcript] .markdown > :first-child')
      // Until its Markdown is drawn, a reply's text only holds its place, unseen.
      const drawn = first && getComputedStyle(first)
      if (drawn?.visibility === 'visible' && sides.at(-1) !== drawn.direction)
        sides.push(drawn.direction)
      requestAnimationFrame(look)
    }
    look()
  })
  await chat.keyboard.press('Enter')
  await session.waitForTurn(0)
  await expect(chat.locator('.markdown li')).toHaveCount(5)
  // On a busy machine the reply is all there a frame before `look` sees it.
  await expect
    .poll(() => chat.evaluate(() => (window as Window & { __sides?: string[] }).__sides))
    .toEqual(['rtl'])
  const sent = await chat.locator('[data-user-message]').evaluate((message) => {
    const at = (text: string) => {
      const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = node.textContent?.indexOf(text) ?? -1
        if (start < 0) continue
        const range = document.createRange()
        range.setStart(node, start)
        range.setEnd(node, start + text.length)
        return range.getBoundingClientRect()
      }
      throw new Error(`No ${text}`)
    }
    const edge = message.getBoundingClientRect()
    return { arabic: edge.right - at('غيّر').right, english: at('Then').left - edge.left }
  })
  // Each line starts at its own side, inside the bubble's 12px.
  expect(sent.arabic).toBeCloseTo(12, 0)
  expect(sent.english).toBeCloseTo(12, 0)

  // A list's numbers and bullets stand in the room beside its text: on the text's side, and in view.
  const items = await chat.locator('.markdown li').evaluateAll((all) =>
    all.map((item) => {
      const reply = item.closest('.markdown')?.getBoundingClientRect()
      const own = item.getBoundingClientRect()
      if (!reply) throw new Error('No reply')
      const right = getComputedStyle(item).direction === 'rtl'
      const room = right ? reply.right - own.right : own.left - reply.left
      return { right, room: Math.round(room), marker: getComputedStyle(item).listStyleType }
    }),
  )
  const size = items[0]?.room ?? 0
  expect(size).toBeGreaterThan(12)
  const marker = (right: boolean, style: string) => ({ right, room: size, marker: style })
  expect(items).toEqual([
    marker(true, 'decimal'),
    marker(false, 'decimal'),
    marker(true, 'decimal'),
    marker(false, 'disc'),
    marker(true, 'disc'),
  ])

  await box.focus()
  await chat.keyboard.insertText('In English')
  await chat.keyboard.press('Enter')
  await session.waitForTurn(1)
  const english = chat.locator('.markdown').last()
  await expect(english.locator('li')).toHaveCount(1)
  expect(await english.evaluate((reply) => reply.querySelectorAll('[dir]').length)).toBe(0)
})

test("a full stop ends its sentence on the left everywhere in the chat that isn't a reply", async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await session.expandChat()
  const snapshot = await session.chatSnapshot()
  const now = Date.now()
  const turn: Turn = {
    id: 'right-turn',
    index: 0,
    prompt: 'رسالة.',
    context: [],
    status: 'running',
    error: null,
    startedAt: now,
    endedAt: null,
    reverted: false,
    changes: [],
    items: [
      { kind: 'plan', id: 'plan', entries: [{ content: 'خطة.', status: 'pending' }] },
      { kind: 'thought', id: 'thought', text: 'فكرة.' },
      { kind: 'text', id: 'text', text: 'One.' },
      { kind: 'steer', id: 'steer', prompt: 'لاحقة.', context: [] },
      {
        kind: 'permission',
        id: 'question',
        title: '`App.tsx` سؤال.',
        message: 'شرح.',
        toolKind: 'question',
        locations: [],
        sensitive: false,
        resolved: null,
        options: [
          { optionId: 'a', name: 'خيار.', description: 'وصف.', kind: 'answer' },
          { optionId: 'b', name: 'English', description: 'تفصيل.', kind: 'answer' },
        ],
      },
    ],
  }
  const queued = { id: 'queued', prompt: 'منتظرة.', context: [], attachments: [] }
  await session.app.evaluate(
    ({ webContents }, value) => {
      const chat = webContents
        .getAllWebContents()
        .find((contents) => contents.getURL().endsWith('/chat.html'))
      if (!chat) throw new Error('Missing chat renderer')
      // Any word from main about its own, empty chat would bring that one back.
      const send = chat.send.bind(chat)
      chat.send = (channel, ...args) => {
        if (channel !== 'chat:meta') send(channel, ...args)
      }
      chat.send('chat:reset', value)
    },
    { ...snapshot, meta: { ...snapshot.meta, queue: [queued] }, turns: [turn] },
  )
  const { chat } = session
  await chat.getByRole('button', { name: 'Thinking' }).click()
  const stops = () =>
    chat.evaluate(() => {
      const at: Record<string, string> = {}
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const word = /[\u0600-\u06ff]+(?=\.$)/.exec(node.textContent ?? '')
        if (!word) continue
        const box = (from: number, to: number) => {
          const range = document.createRange()
          range.setStart(node, from)
          range.setEnd(node, to)
          return range.getBoundingClientRect()
        }
        const end = word.index + word[0].length
        const left = box(end, end + 1).left < box(word.index, word.index + 1).left
        at[word[0]] = left ? 'left' : 'right'
      }
      return at
    })
  const all = ['رسالة', 'خطة', 'فكرة', 'لاحقة', 'سؤال', 'شرح', 'خيار', 'وصف', 'تفصيل', 'منتظرة']
  await expect.poll(stops).toEqual(Object.fromEntries(all.map((word) => [word, 'left'])))
})
