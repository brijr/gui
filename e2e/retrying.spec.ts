import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { electronExecutable, waitFor } from './helpers/env'
import { type GuiSession, standInsFile } from './helpers/session'
import { expect, test } from './helpers/test'

// The model's server fails and the agent asks it again by itself: the chat's Working line says so
// for as long as it lasts. A stand-in ACP agent (a small Node script, in Muse Code's place) tells
// of it as Codex's adapter does. No login, no usage.

/** LONG answers in more lines than the chat shows. Else it tells of a try for each file that comes. */
const AGENT_SCRIPT = String.raw`
const { existsSync } = require('node:fs')
const [go] = process.argv.slice(2)
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const until = async (step) => {
  while (!existsSync(go + step)) await new Promise((resolve) => setTimeout(resolve, 10))
}
const prompt = async ({ sessionId, prompt }) => {
  const notify = (update) => write({ method: 'session/update', params: { sessionId, update } })
  const say = (text) => notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  const fails = (attempt) =>
    notify({
      sessionUpdate: 'session_info_update',
      _meta: { codex: { error: {
        message: 'Reconnecting... ' + attempt + '/5', willRetry: true,
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 529 } },
      } } },
    })
  if (JSON.stringify(prompt).includes('LONG')) {
    say(Array.from({ length: 40 }, (_, i) => 'Line ' + (i + 1) + '.').join('\n\n'))
    return { stopReason: 'end_turn' }
  }
  for (const attempt of [2, 3]) {
    await until(attempt)
    fails(attempt)
  }
  await until('answer')
  say('Here it is.')
  await until('end')
  return { stopReason: 'end_turn' }
}
const handle = ({ id, method, params }) => {
  if (method === undefined || id === undefined) return
  if (method === 'initialize')
    return write({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  if (method === 'session/new') return write({ id, result: { sessionId: 'session-1' } })
  if (method === 'session/prompt')
    return void prompt(params).then((result) => write({ id, result }))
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

/** Stands the script in for Muse Code, makes it the chat's agent, and returns what lets it go on. */
async function useStandIn(session: GuiSession) {
  const script = join(session.fixture.base, 'retrying-agent.cjs')
  const go = join(session.fixture.base, 'go-')
  writeFileSync(script, AGENT_SCRIPT)
  const standIn = {
    command: electronExecutable(),
    args: [script, go],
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
  return (step: string) => writeFileSync(go + step, '')
}

test('the Working line says that the agent asks a failing server again', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  const go = await useStandIn(session)
  const { chat } = session
  await chat.evaluate(() => window.gui.send('LONG'))
  await session.waitForTurn(0)
  await chat.evaluate(() => {
    const status = document.querySelector('p[role=status]')
    const heard: string[] = []
    Object.assign(window, { heard })
    if (!status) throw new Error('Nothing speaks to a screen reader')
    new MutationObserver(() => heard.push(status.textContent ?? '')).observe(status, {
      characterData: true,
      childList: true,
      subtree: true,
    })
  })
  await chat.evaluate(() => window.gui.send('And this?'))
  const working = chat.getByText(/^Working \d/)
  await expect(working).toBeVisible()
  const place = () =>
    chat.evaluate(() => {
      const view = document.querySelector('[data-transcript]')
      const rows = view?.querySelectorAll('[data-turn-row]')
      const spinner = rows?.[rows.length - 1].querySelector('svg.animate-spin, .animate-spin')
      const box = spinner?.getBoundingClientRect()
      return {
        fromEnd: view && Math.round(view.scrollHeight - view.scrollTop - view.clientHeight),
        // Twice its middle: its edges go in and out as it turns, once a second, like the polls.
        spinner: box ? Math.round(box.left + box.right) : -1,
      }
    })
  await expect.poll(async () => (await place()).fromEnd, 'the new message to glide in').toBe(0)
  const before = await place()

  // Each try takes the place of the one before, where Working was.
  const line = chat.getByText(/Trying again/).and(chat.locator('span'))
  for (const attempt of [2, 3]) {
    go(String(attempt))
    await expect(line).toHaveText(`The agent’s servers are busy. Trying again (${attempt} of 5).`)
    await expect(line).toHaveCount(1)
    await expect(working).toHaveCount(0)
    // Still at the end of the chat, with its spinner where it was.
    await expect.poll(place).toEqual(before)
    if (attempt === 2) await session.shot('retrying')
  }

  // Gone as soon as the agent goes on, and nothing of it stays behind.
  go('answer')
  await expect(chat.getByText('Here it is.')).toBeVisible()
  await expect(line).toHaveCount(0)
  await expect(working).toBeVisible()
  go('end')
  const { turn } = await session.waitForTurn(1)
  expect(turn.items.map((item) => item.kind)).toEqual(['text'])
  await expect
    .poll(() => chat.evaluate(() => (window as unknown as { heard: string[] }).heard.at(-1)))
    .toMatch(/finished$/)
  // A screen reader hears of it once, not of each try.
  const heard = await chat.evaluate(() => (window as unknown as { heard: string[] }).heard)
  expect(heard.filter((words) => words.includes('Trying again'))).toEqual([
    'The agent’s servers are busy. Trying again.',
  ])
})
