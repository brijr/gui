import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { type Step, wake } from '../fixtures/fake-acp-agent'
import type { Act } from '../fixtures/fake-claude'
import {
  agentPid,
  type Chat,
  cleanUp,
  end,
  history,
  noVersions,
  open,
  planFile,
  replan,
  scene,
  times,
  until,
} from './agent-chat'
import { next, texts, withClaude } from './claude-chat'

const WHY = 'The agent’s servers failed.'

/** The tries the chat told of, in order, with null for each time it stopped telling. */
function told({ controller }: Chat) {
  const seen: (string | null)[] = []
  let last = controller.meta.retrying
  controller.on('meta', ({ retrying }) => {
    if (retrying === last) return
    last = retrying
    seen.push(retrying && `${retrying.attempt} of ${retrying.of}`)
  })
  return seen
}
const now = (chat: Chat) => chat.meta().retrying
const showing = (chat: Chat, attempt: number) =>
  until(`try ${attempt} is told`, () => now(chat)?.attempt === attempt)

// Claude, as its Claude Code tells it.
const retry = (attempt: number): Act =>
  `tells:${JSON.stringify({ subtype: 'api_retry', attempt, max_retries: 10, error_status: 500 })}`
const THINKS: Act = `tells:${JSON.stringify({ subtype: 'thinking_tokens', estimated_tokens: 5 })}`

// Codex, and what an agent does by itself, with the agent of fixtures/fake-acp-agent.ts.
const reconnects = (attempt: number, sessionId?: string): Step =>
  `sends:${JSON.stringify({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'session_info_update',
        _meta: {
          codex: {
            error: {
              message: `Reconnecting... ${attempt}/5`,
              codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 500 } },
              willRetry: true,
            },
          },
        },
      },
    },
  })}`
const helper = (state: object): Step =>
  `sends:${JSON.stringify({
    method: 'session/update',
    params: {
      update: { sessionUpdate: 'subagent_update', sessionId: 'helper', title: 'Helper', state },
    },
  })}`
const progress = (call: string, attempt?: number, agent_id = 'helper'): Step =>
  `sends:${JSON.stringify({
    method: '_claude/sdkMessage',
    params: {
      message: {
        type: 'tool_progress',
        parent_tool_use_id: call,
        ...(attempt && {
          subagent_retry: { agent_id, attempt, max_retries: 10, error_status: 529 },
        }),
      },
    },
  })}`

try {
  // A first try that works at once isn't worth a word. From the second on each is told as it
  // comes, in the place of the one before, until the answer goes on.
  await withClaude(
    [retry(1), 'says:Hello', 'wait:go', retry(1), retry(2), retry(3), 'says: there'],
    async (chat) => {
      const seen = told(chat)
      chat.controller.send('Hi')
      await until('its answer', () => texts(chat.turn()).join('') === 'Hello')
      assert.deepEqual(seen, [])
      end('go')
      await chat.over()
      assert.deepEqual(seen, ['2 of 10', '3 of 10', null])
      // Nothing of it is part of the conversation, saved or not.
      assert.deepEqual(texts(chat.turn()), ['Hello there'])
      assert.equal(chat.turn()?.items.length, 1)
      await chat.controller.dispose()
      assert.doesNotMatch(readFileSync(chat.file, 'utf8'), /servers failed|retry/)
    },
  )

  // A first try that takes a while is told too, once nothing has come for three seconds. Thinking
  // that isn't shown says that Claude goes on, and so does a step.
  await withClaude([retry(1), 'wait:go', THINKS, 'wait:more', retry(2), 'run:it'], async (chat) => {
    const seen = told(chat)
    const sent = performance.now()
    chat.controller.send('Hi')
    await showing(chat, 1)
    assert.ok(performance.now() - sent >= 2900, 'told too early')
    assert.deepEqual(now(chat), { why: WHY, attempt: 1, of: 10 })
    end('go')
    await until('it goes on', () => now(chat) === null)
    end('more')
    await chat.over()
    assert.deepEqual(seen, ['1 of 10', null, '2 of 10', null])
  })

  // Broken off in the middle of its answer, the last words of which come together with the news.
  await withClaude(['says:He', 'says:l', retry(1), 'wait:go', 'says:lo'], async (chat) => {
    const seen = told(chat)
    chat.controller.send('Hi')
    await showing(chat, 1)
    end('go')
    await chat.over()
    assert.deepEqual(seen, ['1 of 10', null])
  })

  // Stop takes it away at once, and what still comes doesn't bring it back.
  await scene({ claude: { before: [reconnects(2), 'wait:go', reconnects(3)] } }, async (chat) => {
    chat.controller.send('Hi')
    await showing(chat, 2)
    const seen = told(chat)
    const stopped = chat.controller.cancel()
    assert.equal(now(chat), null)
    await stopped
    await chat.over()
    assert.deepEqual(seen, [null])
  })
  // One not told yet stays untold.
  await withClaude([], async (chat) => {
    const seen = told(chat)
    next([retry(1), 'wait:go'])
    chat.controller.send('Hi')
    await until('Claude told of it', () => times('told') === 1)
    await sleep(100)
    await chat.controller.cancel()
    await chat.over()
    await sleep(3300)
    assert.deepEqual(seen, [])
  })

  // The message fails in the end, the agent is gone, or Gui closes.
  const fails: Step[] = [reconnects(2), 'wait:go']
  const plan = (before: Step[], more: object = {}) => ({ claude: { before, ...more } })
  await scene(plan(fails, { fails: true }), async (chat) => {
    chat.controller.send('Hi')
    await showing(chat, 2)
    end('go')
    await chat.over()
    assert.deepEqual([chat.turn()?.status, now(chat)], ['error', null])
  })
  await scene(plan(fails), async (chat) => {
    chat.controller.send('Hi')
    await showing(chat, 2)
    process.kill(agentPid(), 'SIGKILL')
    await chat.over()
    assert.equal(now(chat), null)
  })
  await scene(plan(fails), async (chat) => {
    chat.controller.send('Hi')
    await showing(chat, 2)
    // Opened again, a chat that was closed as it said so has nothing of it.
    await chat.controller.dispose()
    const saved = await history.loadHistory(chat.file)
    const again = await open(chat.root, noVersions(), saved)
    assert.deepEqual([now(again), again.turn()?.items], [null, []])
    await again.close()
  })

  // An agent slow to start hasn't been silent for as long: its first try isn't told either.
  await scene({ startMs: 3200, ...plan([reconnects(1), 'say:Hello']) }, async (chat) => {
    const seen = told(chat)
    chat.controller.send('Hi')
    await chat.over()
    assert.deepEqual([texts(chat.turn()), seen], [['Hello'], []])
  })

  // What it does by itself, between messages.
  await scene(plan([]), async (chat) => {
    chat.controller.send('Start the build')
    await chat.over()
    const seen = told(chat)
    wake(planFile, ['running', reconnects(1), reconnects(2), 'say:Built.', 'idle'])
    await until('its own turn', () => chat.controller.snapshot().turns.length === 2)
    await chat.over()
    assert.deepEqual(seen, ['2 of 5', null])
  })

  // A subagent's servers: only what it does itself says that it goes on, or that it has ended. One
  // Gui doesn't know, and one whose progress is another call's, change nothing.
  const word = (sessionId?: string): Step =>
    `sends:${JSON.stringify({
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'word',
          content: { type: 'text', text: 'Word' },
        },
      },
    })}`
  const RUNS = helper({ state: 'running' })
  const ENDS = helper({ state: 'idle', stopReason: 'end_turn' })
  const goesOn: Record<string, [Step, Step]> = {
    word: [reconnects(2, 'helper'), word('helper')],
    end: [reconnects(2, 'helper'), ENDS],
    progress: [progress('call', 2), progress('call')],
  }
  for (const [how, [asks, on]] of Object.entries(goesOn)) {
    const before = [
      RUNS,
      reconnects(3, 'stranger'),
      progress('its', 3, 'stranger'),
      asks,
      word(),
      progress('other'),
      'wait:go',
      on,
    ]
    await scene(plan([...(before as Step[]), 'wait:more', ENDS]), async (chat) => {
      const seen = told(chat)
      chat.controller.send('Hi')
      await until('its own word', () => texts(chat.turn()).join('') === 'Word')
      await sleep(100)
      assert.equal(now(chat)?.attempt, 2, how)
      end('go')
      await until(`it goes on: ${how}`, () => now(chat) === null)
      end('more')
      await chat.over()
      assert.deepEqual(seen, [how === 'progress' ? '2 of 10' : '2 of 5', null], how)
    })
  }

  // Told while a message waits, which goes out all the same.
  await scene(plan(fails), async (chat) => {
    chat.controller.send('Hi')
    await showing(chat, 2)
    replan(plan([]) as never)
    chat.controller.send('And this')
    end('go')
    await until('both went out', () => chat.controller.snapshot().turns.length === 2)
    await chat.over()
    assert.deepEqual([chat.turn()?.status, now(chat)], ['done', null])
  })

  console.log('Asking a failing server again passed.')
} finally {
  await cleanUp()
}
process.exit(0)
