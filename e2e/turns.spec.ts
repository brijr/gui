import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { MAX_TOOL_LOCATIONS, MAX_TOOL_TITLE } from '../src/shared/bounded'
import { clickAnswer } from './helpers/answer'
import { electronExecutable, sleep, waitFor } from './helpers/env'
import { type GuiSession, standInsFile } from './helpers/session'
import { expect, test } from './helpers/test'

// How a turn reads in the chat: steps folded into a summary, permission cards as questions with their buttons in macOS order, effort levels under
// Gui's own names, the transcript pinned to its newest line as the composer's stack grows,
// and a browser error Vite re-logs counted once. A stand-in ACP agent (a small Node script)
// takes Muse Code's place through GUI_AGENT_STAND_INS, so it gets Muse's settings. No agent
// login or usage is needed.

/**
 * Speaks ACP (ndjson JSON-RPC) on stdio. Offers a model and an effort setting whose levels
 * are the ids Gui names itself plus one it doesn't ("turbo"). A prompt containing NOISE
 * reads a file and runs a command; ASK asks
 * to run a command; LONG writes a long answer, starts a step, and then waits for Stop. FAIL
 * fails the first time with the provider's raw overloaded error, and answers the next. EDIT
 * asks to edit package.json, with the change it would make. PLAN finishes a two-item plan.
 * BIG writes a file with a heredoc command of about 80 KB that prints as much, and reads 250
 * files in one step. MIXED streams its thinking and its answer interleaved, a few words each.
 */
const AGENT_SCRIPT = String.raw`
const { appendFileSync } = require('node:fs')
const [log] = process.argv.slice(2)
const state = { mode: 'allowAll', model: 'swift', effort: 'xhigh' }
const EFFORTS = [['minimal', 'Minimal'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'],
  ['xhigh', 'Xhigh'], ['max', 'Max'], ['turbo', 'Turbo mode']]
const select = (id, name, currentValue, options, extra = {}) =>
  ({ id, name, type: 'select', currentValue, options, ...extra })
const configOptions = () => [
  select('mode', 'Mode', state.mode,
    [['allowAll', 'Allow all'], ['promptUnmatched', 'Ask before unmatched actions'],
      ['onRequest', 'Ask on request']].map(([value, name]) => ({ value, name })),
    { category: 'mode' }),
  select('model', 'Model', state.model,
    [{ value: 'swift', name: 'Swift' }, { value: 'sage', name: 'Sage' }], { category: 'model' }),
  select('effort', 'Effort', state.effort,
    EFFORTS.map(([value, name]) => ({ value, name })), { category: 'thought_level' }),
]
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const notify = (sessionId, update) => write({ method: 'session/update', params: { sessionId, update } })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const pending = new Map()
let lastId = 1000
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = ++lastId
    pending.set(id, resolve)
    write({ id, method, params })
  })
let cwd = ''
let stop = null
let failed = false

const prompt = async ({ sessionId, prompt }) => {
  const text = prompt.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
  const tool = (toolCallId, title, kind, extra = {}) =>
    notify(sessionId, { sessionUpdate: 'tool_call', toolCallId, title, kind, status: 'in_progress', ...extra })
  const done = (toolCallId, extra = {}) =>
    notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', ...extra })
  const say = (words) =>
    notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: words } })
  if (text.includes('FAIL') && !failed) {
    failed = true
    throw { code: -32603, message: 'Internal error', data: { details: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_e2e"}' } }
  }
  if (text.includes('FAIL')) say('Recovered.')
  if (text.includes('NOISE')) {
    tool('read-1', 'Read src/App.tsx', 'read', { locations: [{ path: cwd + '/src/App.tsx' }] })
    await sleep(1100)
    done('read-1')
    tool('lint-1', 'npm run lint', 'execute')
    done('lint-1')
    say('Checked.')
  } else if (text.includes('ASK')) {
    const toolCall = { toolCallId: 'build-1', title: 'npm run build', kind: 'execute', status: 'pending' }
    notify(sessionId, { sessionUpdate: 'tool_call', ...toolCall })
    const options = [
      { optionId: 'always', name: 'Always Allow', kind: 'allow_always' },
      { optionId: 'once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    ]
    await ask('session/request_permission', { sessionId, toolCall, options })
    done('build-1')
    say('The build passes.')
  } else if (text.includes('THREE')) {
    const request = (toolCallId, title) => {
      const toolCall = { toolCallId, title, kind: 'execute', status: 'pending' }
      notify(sessionId, { sessionUpdate: 'tool_call', ...toolCall })
      const options = [
        { optionId: 'once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ]
      return ask('session/request_permission', { sessionId, toolCall, options })
    }
    const first = request('three-1', 'npm run build')
    await sleep(700)
    await Promise.all([first, request('three-2', 'rm -rf dist'), request('three-3', 'npm test')])
  } else if (text.includes('OWN WORDS')) {
    const toolCall = { toolCallId: 'search-1', title: 'Search the web', kind: 'fetch', status: 'pending' }
    notify(sessionId, { sessionUpdate: 'tool_call', ...toolCall })
    const options = [
      { optionId: 'always', name: 'Allow search via Exa, Firecrawl, Tavily and Parallel for every chat in this project', kind: 'allow_always' },
      { optionId: 'never', name: 'Never search the web in this project, whatever is asked of me here', kind: 'reject_always' },
    ]
    await ask('session/request_permission', { sessionId, toolCall, options })
    done('search-1')
  } else if (text.includes('PLAN')) {
    const plan = (status) => notify(sessionId, { sessionUpdate: 'plan', entries: [
      { content: 'Find the button', status: 'completed', priority: 'medium' },
      { content: 'Make it blue', status, priority: 'medium' },
    ] })
    plan('in_progress')
    await sleep(300)
    plan('completed')
    say('Planned.')
  } else if (text.includes('EDIT')) {
    const path = cwd + '/package.json'
    const toolCall = { toolCallId: 'edit-1', title: 'Edit package.json', kind: 'edit', status: 'pending',
      locations: [{ path }],
      content: [{ type: 'diff', path, oldText: '{\n  "name": "app",\n  "version": "1.0.0"\n}',
        newText: text.includes('60 LINES')
          ? '{\n  "name": "app",\n' + Array.from({ length: 60 }, (_, i) => '  "part' + i + '": true,\n').join('') + '  "version": "1.0.0"\n}'
          : '{\n  "name": "app",\n  "version": "1.1.0",\n  "description": "<img src=x onerror=alert(1)>"\n}' }] }
    notify(sessionId, { sessionUpdate: 'tool_call', ...toolCall })
    const options = [
      { optionId: 'once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    ]
    await ask('session/request_permission', { sessionId, toolCall, options })
    done('edit-1')
  } else if (text.includes('BIG')) {
    const body = Array.from({ length: 4000 }, (_, i) => 'row ' + i + ': 0123456789').join('\n')
    tool('heredoc-1', "cat > src/data.txt <<'EOF'\n" + body + '\nEOF', 'execute')
    done('heredoc-1', { content: [{ type: 'content', content: { type: 'text', text: body } }], rawOutput: { stdout: body } })
    const locations = Array.from({ length: 250 }, (_, i) => ({ path: cwd + '/src/File' + i + '.tsx' }))
    tool('many-1', 'Read files', 'read', { locations })
    done('many-1')
    say('Written.')
  } else if (text.includes('MIXED')) {
    const think = (words) =>
      notify(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: words } })
    const answer = ['I’m checking token usage', ', shared component', ' coverage', ' before answering.']
    const thinking = ['Base resets', ' and old comments', ' are not relevant', ' here.']
    for (const [i, words] of answer.entries()) {
      think(thinking[i])
      say(words)
      await sleep(60)
    }
  } else if (text.includes('LONG')) {
    const lines = Array.from({ length: 60 }, (_, i) => 'Line ' + (i + 1) + ' of the answer.')
    say(lines.join('\n\n'))
    tool('look-1', 'Read src/main.tsx', 'read', { locations: [{ path: cwd + '/src/main.tsx' }] })
    await new Promise((resolve) => { stop = resolve })
    return { stopReason: 'cancelled' }
  }
  return { stopReason: 'end_turn' }
}

const handle = (message) => {
  const { id, method, params } = message
  if (method === undefined) {
    pending.get(id)?.(message.result)
    pending.delete(id)
    return
  }
  if (method === 'session/cancel') {
    stop?.()
    for (const resolve of pending.values()) resolve({ outcome: { outcome: 'cancelled' } })
    pending.clear()
    return
  }
  if (id === undefined) return
  appendFileSync(log, JSON.stringify({ pid: process.pid, method }) + '\n')
  if (method === 'initialize') {
    return write({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  }
  if (method === 'session/new') {
    cwd = params.cwd
    return write({ id, result: { sessionId: 'session-1', configOptions: configOptions() } })
  }
  if (method === 'session/set_config_option') {
    state[params.configId] = params.value
    return write({ id, result: { configOptions: configOptions() } })
  }
  if (method === 'session/prompt') {
    prompt(params).then((result) => write({ id, result }), (error) => write({ id, error }))
    return
  }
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

/** Stands the script in for Muse Code and makes it the chat's agent. */
async function useStandIn(session: GuiSession) {
  const { base } = session.fixture
  const script = join(base, 'turns-agent.cjs')
  writeFileSync(script, AGENT_SCRIPT)
  const standIn = {
    command: electronExecutable(),
    args: [script, join(base, 'turns-agent.ndjson')],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  }
  writeFileSync(standInsFile(session.fixture), JSON.stringify({ muse: standIn }))
  // Checked again so the stand-in replaces what launch found (on CI, no `muse` installed).
  await session.chrome.evaluate(() => window.gui.checkAgents())
  const ready = async () =>
    (await session.state()).agents.some((agent) => agent.id === 'muse' && agent.status === 'ready')
  await waitFor(ready, 'the stand-in to be checked')
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await session.chrome.evaluate(() => window.gui.setAgent('muse'))
  const selected = async () => (await session.chatSnapshot()).meta.agentId === 'muse'
  await waitFor(selected, 'the stand-in to be the chat agent')
}

const send = (chat: Page, text: string) =>
  chat.evaluate((message) => window.gui.send(message), text)

test('a turn reads as steps, permission cards ask in macOS order, effort levels use Gui’s names', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await useStandIn(session)
  const { chat } = session

  // Known effort ids get Gui's labels, in the model button and the picker; others pass through.
  await waitFor(async () => (await session.chatSnapshot()).meta.models, "the agent's models")
  const model = chat.getByRole('button', { name: 'Model: Swift, effort Extra high' })
  await expect(model).toHaveText('Swift · Extra high')
  await model.click()
  const picker = chat.getByRole('dialog', { name: 'Choose a model' })
  await expect(picker.getByRole('group', { name: 'Effort' }).getByRole('button')).toHaveText([
    'Minimal',
    'Low',
    'Medium',
    'High',
    'Extra high',
    'Max',
    'Turbo mode',
  ])
  await chat.keyboard.press('Escape')
  await expect(picker).toHaveCount(0)

  // Ask, so the command below asks.
  await chat.evaluate(() => window.gui.setAutoApprove(false))
  await waitFor(async () => !(await session.chatSnapshot()).meta.autoApprove, 'Ask mode')

  // The steps fold into a summary with how long they took, and open to human labels with the raw command beside them.
  expect(await send(chat, 'NOISE Check the button.')).toBe(true)
  const { turn: checked } = await session.waitForTurn(0)
  expect(checked.status).toBe('done')
  const tools = checked.items.flatMap((item) => (item.kind === 'tool' ? [item.title] : []))
  expect(tools).toEqual(['Read src/App.tsx', 'npm run lint'])
  const summary = chat.getByRole('button', { name: /^2 steps\s*·\s*\ds$/ })
  await expect(summary).toBeVisible()
  await summary.click()
  await expect(chat.getByRole('list', { name: 'Steps' }).getByRole('listitem')).toHaveText([
    /^Read App\.tsx\s*src\/App\.tsx/,
    /^Run a command\s*npm run lint/,
  ])

  // The card asks a question, shows the command, and offers Don't allow, then Allow: last,
  // and primary. The agent's "Always allow" isn't offered (Auto mode does that job).
  const composer = chat.locator('[data-composer]')
  await chat.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  expect(await send(chat, 'ASK Run the build.')).toBe(true)
  const card = chat.getByRole('region', { name: 'Run a command?' })
  await expect(card).toBeVisible()
  // The card doesn't pull the keyboard in from wherever the user types (⌘↩ answers it from
  // anywhere); the chat's status line reads it out instead.
  await expect(chat.getByRole('status').filter({ hasText: 'Permission needed' })).toHaveText(
    'Permission needed: npm run build',
  )
  await sleep(300)
  await expect(composer).not.toBeFocused()
  await expect(card.getByText('npm run build', { exact: true })).toBeVisible()
  const buttons = card.getByRole('button')
  // Each named as it says; the card waiting longest shows the keys that answer it.
  await expect(buttons).toHaveText(['Don’t allow⌘⌫', 'Allow⌘↩'])
  for (const [i, name] of ['Don’t allow', 'Allow'].entries()) {
    await expect(buttons.nth(i)).toHaveAccessibleName(name)
  }
  await expect(buttons.last()).toHaveClass(/\bbg-accent\b/)
  // Answered from the keyboard, the keyboard moves on to the message box as the card goes.
  await buttons.last().focus()
  await chat.keyboard.press('Enter')
  await expect(composer).toBeFocused()

  // Answered, the answer goes on the step's own row: no second line for it.
  const { turn: asked } = await session.waitForTurn(1)
  const permission = asked.items.find((item) => item.kind === 'permission')
  expect(permission?.kind === 'permission' && permission.resolved).toBe('once')
  await expect(card).toHaveCount(0)
  const article = chat.getByRole('article').nth(1)
  await expect(article.getByText('Allowed', { exact: true })).toHaveCount(0)
  await article.getByRole('button', { name: /^1 step/ }).click()
  await expect(article.getByRole('list', { name: 'Steps' }).getByRole('listitem')).toHaveText([
    /^Run a command\s*npm run build\s*Allowed/,
  ])

  // A known failure reads in plain words, the agent's raw error in its details, and Retry
  // sends the same message again.
  expect(await send(chat, 'FAIL Try the build again.')).toBe(true)
  const { turn: failedTurn } = await session.waitForTurn(2)
  expect(failedTurn.status).toBe('error')
  const failure = chat.getByRole('article').nth(2)
  await expect(
    failure.getByText('The agent’s servers are busy. Try again in a minute.'),
  ).toBeVisible()
  await expect(failure.getByText(/overloaded_error/)).toHaveCount(0)
  await failure.getByRole('button', { name: 'Details' }).click()
  await expect(failure.getByText(/API Error: 529 .*overloaded_error/)).toBeVisible()
  await session.shot('turn-error-retry')
  const retry = failure.getByRole('button', { name: 'Retry' })
  await retry.focus()
  await chat.keyboard.press('Enter')
  const { turn: retried } = await session.waitForTurn(3)
  expect(retried.status).toBe('done')
  expect(retried.prompt).toBe(failedTurn.prompt)
  await expect(chat.getByText('Recovered.')).toBeVisible()
  await expect(composer).toBeFocused()
  await expect(chat.getByRole('button', { name: 'Retry' })).toHaveCount(0)

  // Asked to edit a file, the card shows the lines it would change, as text, never markup.
  expect(await send(chat, 'EDIT Bump the version.')).toBe(true)
  const edit = chat.getByRole('region', { name: 'Edit package.json?' })
  await expect(edit).toBeVisible()
  await expect(edit.getByRole('region', { name: 'Changes' }).getByRole('listitem')).toHaveText([
    /Removed\s*"version": "1\.0\.0"$/,
    /Added\s*"version": "1\.1\.0",$/,
    /Added\s*"description": "<img src=x onerror=alert\(1\)>"$/,
  ])
  await expect(edit.locator('img')).toHaveCount(0)
  await session.shot('permission-diff')
  await clickAnswer(edit.getByRole('button', { name: 'Don’t allow' }))
  expect((await session.waitForTurn(4)).turn.status).toBe('done')

  // A plan with every item done folds to one line, which opens to the list.
  expect(await send(chat, 'PLAN Make the button blue.')).toBe(true)
  expect((await session.waitForTurn(5)).turn.status).toBe('done')
  const planned = chat.getByRole('article').nth(5)
  await expect(planned.getByRole('list', { name: 'Plan' })).toHaveCount(0)
  await planned.getByRole('button', { name: 'Plan · 2 of 2 done' }).click()
  await expect(planned.getByRole('list', { name: 'Plan' }).getByRole('listitem')).toHaveText([
    'Find the button',
    'Make it blue',
  ])

  // A step keeps its command, not what the command printed: the start and the end of a very
  // long one, with how much was left out between; and the first paths of very many.
  expect(await send(chat, 'BIG Write the data.')).toBe(true)
  const { turn: big } = await session.waitForTurn(6)
  const [heredoc, many] = big.items.flatMap((item) => (item.kind === 'tool' ? [item] : []))
  expect(heredoc.title.length).toBeLessThanOrEqual(MAX_TOOL_TITLE)
  expect(heredoc.title).toMatch(
    /^cat > src\/data\.txt <<'EOF'\nrow 0: 0123456789\n[\s\S]*\n… [\d,]+ characters left out …\n[\s\S]*\nrow 3999: 0123456789\nEOF$/,
  )
  expect(JSON.stringify(big).length).toBeLessThan(MAX_TOOL_TITLE * 2)
  expect(many.locations).toHaveLength(MAX_TOOL_LOCATIONS)
  expect(many.moreLocations).toBe(250 - MAX_TOOL_LOCATIONS)
  // The newest turn; turns far above the view aren't mounted, so counting from the top would
  // depend on how tall the earlier ones are.
  const written = chat.getByRole('article').last()
  await written.getByRole('button', { name: /^2 steps/ }).click()
  await expect(written.getByRole('list', { name: 'Steps' }).getByRole('listitem')).toHaveText([
    /^Run a command\s*cat > src\/data\.txt <<'EOF'/,
    /^Read File0\.tsx and 249 more\s*src\/File0\.tsx, .*, and 150 more/,
  ])

  // Thinking streamed together with the answer: one Thinking row, and the answer in one piece.
  expect(await send(chat, 'MIXED Check the tokens.')).toBe(true)
  const { turn: mixed } = await session.waitForTurn(7)
  expect(mixed.items.map((item) => ('text' in item ? [item.kind, item.text] : item.kind))).toEqual([
    ['thought', 'Base resets and old comments are not relevant here.'],
    ['text', 'I’m checking token usage, shared component coverage before answering.'],
  ])
  const answered = chat.getByRole('article').last()
  await expect(answered.getByRole('button', { name: 'Thinking' })).toHaveCount(1)
  await expect(
    answered.getByText('I’m checking token usage, shared component coverage before answering.'),
  ).toBeVisible()

  // However long the edit it asks about, the card comes up with its answers in sight.
  expect(await send(chat, 'EDIT 60 LINES of parts.')).toBe(true)
  await expect(edit).toBeVisible()
  await expect(edit.getByRole('listitem')).toHaveCount(60)
  const inSight = () =>
    edit.getByRole('button', { name: 'Allow', exact: true }).evaluate((button) => {
      const allow = button.getBoundingClientRect()
      const view = button.closest('[data-transcript]')?.getBoundingClientRect()
      return !!view && allow.top >= view.top && allow.bottom <= view.bottom
    })
  await expect.poll(inSight).toBe(true)
  // Still, once whatever else would move it has.
  await sleep(600)
  expect(await inSight()).toBe(true)
  await edit.getByRole('button', { name: 'Don’t allow' }).click()
  expect((await session.waitForTurn(8)).turn.status).toBe('done')
})

test('a click on a card that has only just come up is for what was there before', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await useStandIn(session)
  const { chat } = session
  await chat.evaluate(() => window.gui.setAutoApprove(false))
  await waitFor(async () => !(await session.chatSnapshot()).meta.autoApprove, 'Ask mode')
  const answers = async () =>
    (await session.chatSnapshot()).turns
      .flatMap((turn) => turn.items)
      .flatMap((item) => (item.kind === 'permission' ? [item.resolved] : []))

  // Pressed the moment the second card is there: by the page itself, as nothing else is as quick
  // on a slow computer.
  const pressed = chat.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        new MutationObserver((_, observer) => {
          const card = document.querySelectorAll('section[data-permission]')[1]
          const allow = [...(card?.querySelectorAll('button') ?? [])].at(-1)
          if (!allow) return
          observer.disconnect()
          const box = allow.getBoundingClientRect()
          const at = {
            bubbles: true,
            cancelable: true,
            clientX: box.x + box.width / 2,
            clientY: box.y + box.height / 2,
            pointerId: 1,
          }
          allow.dispatchEvent(new PointerEvent('pointerdown', at))
          const keptFocus = !allow.dispatchEvent(new MouseEvent('mousedown', at))
          allow.dispatchEvent(new PointerEvent('pointerup', at))
          allow.dispatchEvent(new PointerEvent('click', at))
          resolve(keptFocus)
        }).observe(document.body, { childList: true, subtree: true })
      }),
  )
  expect(await send(chat, 'THREE commands.')).toBe(true)
  expect(await pressed).toBe(true)
  await sleep(300)
  expect(await answers()).toEqual([null, null, null])

  // Its keys always count, after such a press too, and so do those of the card that shows them.
  const allows = chat.getByRole('button', { name: 'Allow', exact: true })
  await expect(allows).toHaveCount(3)
  await allows.nth(1).focus()
  await chat.keyboard.press('Enter')
  await expect.poll(answers).toEqual([null, 'once', null])
  await chat.keyboard.press('ControlOrMeta+Enter')
  await expect.poll(answers).toEqual(['once', 'once', null])
  // The last has come to where the first was. Once they've had a moment to see it, a click there
  // is for it.
  await clickAnswer(allows)
  expect((await session.waitForTurn(0)).turn.status).toBe('done')
  expect(await answers()).toEqual(['once', 'once', 'once'])
})

test('a permission card’s options in the agent’s own long words wrap inside their buttons', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await useStandIn(session)
  const { chat } = session
  await chat.evaluate(() => window.gui.setAutoApprove(false))
  await waitFor(async () => !(await session.chatSnapshot()).meta.autoApprove, 'Ask mode')

  expect(await send(chat, 'OWN WORDS Look it up.')).toBe(true)
  const card = chat.locator('[data-permission]')
  const options = card.getByRole('button', { name: /search/i })
  await expect(options).toHaveCount(2)
  const boxes = await options.evaluateAll((buttons) =>
    buttons.map((button) => {
      const text = document.createRange()
      text.selectNodeContents(button)
      const edges = ({ left, right, top, bottom }: DOMRect) => ({ left, right, top, bottom })
      return {
        button: edges(button.getBoundingClientRect()),
        text: edges(text.getBoundingClientRect()),
      }
    }),
  )
  for (const { button, text } of boxes) {
    expect(text.left).toBeGreaterThanOrEqual(button.left)
    expect(text.right).toBeLessThanOrEqual(button.right)
    expect(text.top).toBeGreaterThanOrEqual(button.top)
    expect(text.bottom).toBeLessThanOrEqual(button.bottom)
  }
  // Each on a line of its own.
  const [first, second] = boxes
  expect(second?.button.top).toBeGreaterThanOrEqual(first?.button.bottom ?? Number.NaN)
  await clickAnswer(options.first())
  expect((await session.waitForTurn(0)).turn.status).toBe('done')
})

test('the transcript stays at its newest line as the queue appears; a re-logged error counts once', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await session.waitForPreview()
  await useStandIn(session)
  const { chat } = session

  // One uncaught error in the preview. Vite may re-log it on the dev server too (it does
  // locally, not on CI); either way it counts once (problems.spec pairs the two exactly).
  const preview = await session.previewPage()
  await preview.evaluate(() => {
    setTimeout(() => {
      throw new TypeError('Gui e2e cannot read the list')
    })
  })
  const reported = async () => (await session.chatSnapshot()).meta.problems.length > 0
  await waitFor(reported, 'the error to reach the chat')
  // Time for a re-log, if Vite sends one, to arrive and pass the change throttle.
  await sleep(2000)
  const { meta } = await session.chatSnapshot()
  expect(meta.problems.map((problem) => problem.source)).toEqual(['console'])
  await expect(chat.getByText('1 error in the preview', { exact: true })).toBeVisible()

  // A long answer, then the agent goes quiet: nothing more arrives to scroll the transcript.
  expect(await send(chat, 'LONG Walk me through it.')).toBe(true)
  const transcript = chat.locator('[data-transcript]')
  const atBottom = () =>
    transcript.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2)
  await waitFor(
    () => transcript.evaluate((el) => el.scrollHeight > el.clientHeight + 200),
    'the answer to overflow the transcript',
  )
  await waitFor(atBottom, 'the transcript to follow the answer')

  // Queued messages take room above the composer; the newest line stays in view.
  expect(await send(chat, 'First queued message')).toBe(true)
  expect(await send(chat, 'Second queued message')).toBe(true)
  const queued = chat.getByRole('list', { name: 'Queued messages' }).getByRole('listitem')
  await expect(queued).toHaveCount(2)
  await expect.poll(atBottom, { timeout: 2000 }).toBe(true)

  // Send comes to stand where Stop was. A click made there as it does was for Stop: pressed by
  // the page itself, as nothing else is as quick on a slow computer.
  const composer = chat.locator('[data-composer]')
  await composer.fill('Half a thought')
  const late = chat.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        const button = (name: string) =>
          document.querySelector<HTMLElement>(`form button[aria-label="${name}"]`)
        const box = button('Stop')?.getBoundingClientRect()
        if (!box) throw new Error('No Stop')
        new MutationObserver((_, observer) => {
          const send = button('Send')
          if (!send) return
          observer.disconnect()
          const at = {
            bubbles: true,
            cancelable: true,
            clientX: box.x + box.width / 2,
            clientY: box.y + box.height / 2,
            pointerId: 1,
          }
          send.dispatchEvent(new PointerEvent('pointerdown', at))
          const keptFocus = !send.dispatchEvent(new MouseEvent('mousedown', at))
          send.dispatchEvent(new PointerEvent('click', at))
          resolve(keptFocus)
        }).observe(document.body, { attributes: true, childList: true, subtree: true })
      }),
  )

  // Stop from the keyboard leaves the keyboard in the message box, not on the page.
  await chat.getByRole('button', { name: 'Stop', exact: true }).focus()
  await chat.keyboard.press('Enter')
  const { turn } = await session.waitForTurn(0)
  expect(turn.status).toBe('cancelled')
  await expect(composer).toBeFocused()
  expect(await late).toBe(true)
  await sleep(700)
  await expect(composer).toHaveText('Half a thought')
  // Later, it's for Send.
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(composer).toHaveText('')
})
