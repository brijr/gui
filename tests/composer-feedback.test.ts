import { afterEach, expect, mock, test } from 'bun:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  type OutsideTarget,
  type RunningOutsideServer,
  startOutsideMcpServer,
  WAIT_FEEDBACK_TOOL,
} from '../src/main/outside-mcp'
import { FeedbackTracker } from '../src/main/pick-selection'
import type { ProjectTab as Tab } from '../src/main/tab'
import { MAX_FEEDBACK_MESSAGE } from '../src/shared/bounded'
import type { Picked } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'

mock.module('electron', () => ELECTRON_EXPORTS)
const { ProjectTab } = await import('../src/main/tab')

/** A local tab with real feedback requests, without the Electron views. */
function opening() {
  const meta = {
    selection: [
      { id: 'a', selector: 'h1', note: 'Keep' },
      { id: 'b', selector: 'p' },
    ] as Picked[],
    feedbackRequest: undefined as string | null | undefined,
  }
  const chat = {
    meta,
    setFeedbackRequest: (id?: string | null) => {
      meta.feedbackRequest = id
    },
    setSelection: (picks: Picked[]) => {
      meta.selection = picks
    },
  }
  const tab: Tab = Object.assign(Object.create(ProjectTab.prototype), {
    state: {},
    unsent: {},
    resources: { chat, generation: 0, stillCurrent: () => true },
    feedbackWaiters: new Set(),
    feedbackTracker: new FeedbackTracker(),
    picker: { setFeedbackListening() {} },
    syncPhonePicks() {},
  })
  return { tab, meta }
}

test('a composer reply follows exactly one live request on its own tab and the same ordered picks', async () => {
  const { tab, meta } = opening()
  const other = opening()
  const controller = new AbortController()
  const wait = tab.waitForFeedback(controller.signal, 5000)
  const otherWait = other.tab.waitForFeedback(controller.signal, 5000)
  const id = meta.feedbackRequest
  if (!id) throw new Error('Missing feedback request')
  const picks = [...meta.selection]
  const message = 'Like [Selection 1] but smaller'
  expect(await other.tab.sendFeedback(id, message, ['a', 'b'])).toBe(false)
  expect(await tab.sendFeedback(id, message, ['b', 'a'])).toBe(false)
  expect(await tab.sendFeedback(id, message, ['a'])).toBe(false)
  expect(await tab.sendFeedback(id, ' '.repeat(3), ['a', 'b'])).toBe(false)
  expect(await tab.sendFeedback(id, 'x'.repeat(MAX_FEEDBACK_MESSAGE + 1), ['a', 'b'])).toBe(false)
  const second = new AbortController()
  const duplicate = tab.waitForFeedback(second.signal, 5000)
  expect(meta.feedbackRequest).toBeNull()
  expect(await tab.sendFeedback(id, message, ['a', 'b'])).toBe(false)
  second.abort()
  expect((await duplicate).status).toBe('timeout')
  expect(meta.selection).toEqual(picks)
  expect(await tab.sendFeedback(id, message, ['a', 'b'])).toBe(true)
  expect(await wait).toEqual({ status: 'submitted', picks, cursor: 1, message })
  expect(meta.selection).toEqual([])
  expect(meta.feedbackRequest).toBeUndefined()
  expect(await tab.waitForFeedback(controller.signal, 5000, 0)).toEqual({
    status: 'submitted',
    picks,
    cursor: 1,
  })
  controller.abort()
  expect((await otherWait).status).toBe('timeout')
})

test('a disconnected request cannot queue the draft or send it to the next listener', async () => {
  const { tab, meta } = opening()
  const controller = new AbortController()
  const first = tab.waitForFeedback(controller.signal, 5000)
  const id = meta.feedbackRequest
  if (!id) throw new Error('Missing feedback request')
  controller.abort()
  await first
  expect(await tab.sendFeedback(id, 'stale', ['a', 'b'])).toBe(false)
  const next = tab.waitForFeedback(new AbortController().signal, 5000)
  expect(meta.feedbackRequest).toBeTruthy()
  expect(await tab.sendFeedback(id, 'stale', ['a', 'b'])).toBe(false)
  expect(meta.selection).toHaveLength(2)
  tab.submitPickFeedback()
  const result = await next
  expect(result.status).toBe('submitted')
  expect(result).not.toHaveProperty('message', 'stale')
})

const TOKEN = 'k'.repeat(64)
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function until(done: () => boolean) {
  const deadline = Date.now() + 5000
  while (!done()) {
    if (Date.now() > deadline) throw new Error('Timed out')
    await sleep(5)
  }
}

/** A project tab behind the real server, for the MCP library most terminal agents call it with. */
async function served() {
  const { tab, meta } = opening()
  meta.selection = [{ ...PICK, id: 'a' }, { ...PICK, id: 'b', selector: 'p' } as Picked]
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise((resolve) => probe.close(resolve))
  const target = {
    tabId: 'tab',
    kind: 'project',
    name: 'shop',
    root: '/tmp/shop',
    preview: () => '',
    live: () => true,
    closed: new AbortController().signal,
    selection: () => meta.selection,
    waitForFeedback: (...args: Parameters<Tab['waitForFeedback']>) => tab.waitForFeedback(...args),
    backends: { tools: {}, recordings: {}, board: null },
  } as unknown as OutsideTarget
  const server: RunningOutsideServer = await startOutsideMcpServer({
    port,
    enabled: () => true,
    token: () => TOKEN,
    signedIn: () => true,
    target: () => target,
    opener: { list: async () => [], open: () => Promise.reject(new Error('nothing to open')) },
  })
  cleanups.push(() => server.close())
  const url = new URL(`http://127.0.0.1:${port}/mcp`)

  /** An agent; `beforeCancel` holds back its word that it stopped waiting. */
  const agent = async (beforeCancel?: () => Promise<unknown>) => {
    const client = new Client({ name: 'terminal', version: '1' })
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
      fetch: async (input, init) => {
        if (String(init?.body).includes('notifications/cancelled')) await beforeCancel?.()
        return fetch(input, init)
      },
    })
    await client.connect(transport)
    cleanups.push(() => client.close().catch(() => {}))
    const wait = (
      options: { signal?: AbortSignal; timeout?: number } = {},
      args: Record<string, unknown> = { timeoutSeconds: 30 },
    ) =>
      client
        .callTool({ name: WAIT_FEEDBACK_TOOL, arguments: args }, undefined, options)
        .then((result) => (result.content as { text?: string }[]).map((c) => c.text).join('\n'))
    return { client, wait }
  }
  const post = (body: unknown, token = TOKEN, signal?: AbortSignal) =>
    fetch(url, {
      method: 'POST',
      signal,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
    })
  /** The request the message box offers to answer, once there is one. */
  const offered = async () => {
    await until(() => meta.feedbackRequest !== undefined)
    return meta.feedbackRequest as string
  }
  return { tab, meta, agent, post, offered }
}

const PICK = {
  kind: 'element',
  url: 'http://127.0.0.1:5173/',
  viewport: { width: 1280, height: 800 },
  tag: 'h1',
  selector: 'h1',
  text: 'Shop',
  attributes: {},
  outerHTML: '<h1>Shop</h1>',
  rect: { x: 10, y: 20, width: 120, height: 40 },
  styles: {},
  componentStack: [],
  source: null,
  screenshot: null,
} as unknown as Picked

test('an agent whose call timed out or was interrupted is no longer offered the message', async () => {
  const { meta, agent, offered } = await served()
  const { wait } = await agent()

  const timedOut = wait({ timeout: 300 }).catch((error: Error) => error.message)
  await offered()
  expect(await timedOut).toContain('timed out')
  await until(() => meta.feedbackRequest === undefined)

  const esc = new AbortController()
  const interrupted = wait({ signal: esc.signal }).catch((error: Error) => error.message)
  await offered()
  esc.abort('Esc')
  expect(await interrupted).toContain('Esc')
  await until(() => meta.feedbackRequest === undefined)
  expect(meta.selection).toHaveLength(2)
})

test('an agent whose connection closed is no longer offered the message', async () => {
  const { meta, post, offered } = await served()
  const call = (signal: AbortSignal) =>
    post(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: WAIT_FEEDBACK_TOOL, arguments: { timeoutSeconds: 30 } },
      },
      TOKEN,
      signal,
    ).catch(() => null)
  const gone = new AbortController()
  const reply = call(gone.signal)
  await offered()
  gone.abort()
  await reply
  await until(() => meta.feedbackRequest === undefined)

  // Closed while the message was on its way: before the answer was written, and as it was.
  for (const closes of ['before', 'after'] as const) {
    const box = opening()
    const connection = new AbortController()
    const wait = box.tab.waitForFeedback(connection.signal, 5000, undefined, Promise.resolve(false))
    const sending = box.tab.sendFeedback(box.meta.feedbackRequest as string, 'Smaller', ['a', 'b'])
    if (closes === 'before') connection.abort()
    expect((await wait).status).toBe(closes === 'before' ? 'timeout' : 'submitted')
    expect(await sending).toBe(false)
    expect(box.meta.selection.map((pick) => pick.id)).toEqual(['a', 'b'])
    expect(box.meta.feedbackRequest).toBeUndefined()
  }
})

test('only the call named, by someone let in, stops waiting', async () => {
  const { meta, post, offered } = await served()
  const reply = post({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: WAIT_FEEDBACK_TOOL, arguments: { timeoutSeconds: 30 } },
  })
  const request = await offered()
  const cancel = (requestId: unknown, token = TOKEN) =>
    post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } }, token)
  expect((await cancel(8)).status).toBe(202)
  expect((await cancel('7')).status).toBe(202)
  expect((await cancel(undefined)).status).toBe(202)
  expect((await cancel(7, 'x'.repeat(64))).status).toBe(401)
  await sleep(50)
  expect(meta.feedbackRequest).toBe(request)
  expect((await cancel(7)).status).toBe(202)
  await until(() => meta.feedbackRequest === undefined)
  expect((await reply).status).toBe(200)
})

test('a message sent just after the agent gave up stays in the box, and goes with the next wait', async () => {
  const { tab, meta, agent, offered } = await served()
  let hear = () => {}
  const heard = new Promise<void>((resolve) => {
    hear = resolve
  })
  const { wait } = await agent(() => heard)
  const esc = new AbortController()
  const gaveUp = wait({ signal: esc.signal }).catch(() => 'gave up')
  const request = await offered()
  esc.abort()
  expect(await gaveUp).toBe('gave up')

  // Gui hasn't heard, so it still offers; what it hears next is that nobody read the answer.
  expect(meta.feedbackRequest).toBe(request)
  const sending = tab.sendFeedback(request, 'Make [Selection 1] smaller', ['a', 'b'])
  await sleep(50)
  hear()
  expect(await sending).toBe(false)
  expect(meta.selection.map((pick) => pick.id)).toEqual(['a', 'b'])
  expect(meta.feedbackRequest).toBeUndefined()

  // Not replayed without its message; the next send brings both.
  const next = wait({}, { timeoutSeconds: 30, since: 0 })
  expect(await tab.sendFeedback(await offered(), 'Make [Selection 1] smaller', ['a', 'b'])).toBe(
    true,
  )
  expect(await next).toContain('Message from the user: Make [Selection 1] smaller')
  expect(meta.selection).toEqual([])
})

test('picks sent without a message to an agent that just gave up go to the next one that asks', async () => {
  const { tab, meta, agent, offered } = await served()
  let hear = () => {}
  const heard = new Promise<void>((resolve) => {
    hear = resolve
  })
  const { wait } = await agent(() => heard)
  const esc = new AbortController()
  const gaveUp = wait({ signal: esc.signal }).catch(() => 'gave up')
  await offered()
  esc.abort()
  await gaveUp
  tab.submitPickFeedback()
  // A second press while the first is on its way sends nothing twice.
  tab.submitPickFeedback()
  await sleep(50)
  hear()
  await until(() => meta.feedbackRequest === undefined)
  expect(meta.selection).toHaveLength(2)
  expect(await wait()).toContain('Pick IDs: [Selection 1] a, [Selection 2] b')
  expect(meta.selection).toEqual([])
})

test('a second submit while a feedbackUrl webhook is in flight sends nothing twice', async () => {
  let posts = 0
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const server = createServer((_request, response) => {
    posts++
    void held.then(() => {
      response.writeHead(200)
      response.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  try {
    const { tab, meta } = await served()
    Object.assign(tab, {
      id: 'tab-1',
      disposed: false,
      state: { preview: { url: 'http://127.0.0.1:5173/' } },
      feedbackCallback: {
        url: `http://127.0.0.1:${port}/hook`,
        origin: `http://127.0.0.1:${port}`,
      },
      showFeedbackNotice() {},
      syncFeedbackListening() {},
    })
    tab.submitPickFeedback()
    tab.submitPickFeedback()
    await until(() => posts >= 1)
    await sleep(40)
    expect(posts).toBe(1)
    release()
    await until(() => meta.selection.length === 0)
    expect(posts).toBe(1)
  } finally {
    release()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
