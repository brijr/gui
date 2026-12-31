import assert from 'node:assert/strict'
import type { Turn } from '../../src/shared/types'
import type { Step } from '../fixtures/fake-acp-agent'
import type { Act } from '../fixtures/fake-claude'
import { type Chat, cleanUp, end, history, scene, until } from './agent-chat'
import { next, texts, withClaude } from './claude-chat'

const { applyTurnUpdate } = await import('../../src/shared/chat-transport')

const tells = (message: object): Act => `tells:${JSON.stringify(message)}`
const FAILS = tells({ subtype: 'api_retry', attempt: 1, max_retries: 10, error_status: null })
const ASKS = tells({ subtype: 'status', status: 'requesting' })
const whole = (id: string) => tells({ type: 'assistant', message: { id } })

/** The items of a message that has Claude do as `does` says, by kind, with their words. */
async function shows({ controller, over, turn }: Chat, does: Act[]) {
  next(does)
  controller.send('Go on')
  await over()
  return turn()?.items.map((item) => (item.kind === 'text' ? item.text : item.kind))
}

try {
  // The start that broke off goes as the answer begins again, in the page and the saved chat too.
  await withClaude(
    [
      ASKS,
      'writes:a=one ',
      'wait:more',
      'writes:a=two ',
      FAILS,
      'wait:go',
      'writes:b=one ',
      'writes:b=two three',
    ],
    async (chat) => {
      const { controller, turn, over } = chat
      let page: Turn | undefined
      let revision: number | undefined
      controller.on('turnUpdate', (update) => {
        // A copy, as the window gets: the chat goes on writing in the turn it hands over.
        const got = structuredClone(update)
        page = applyTurnUpdate(page, revision, got) ?? assert.fail('The page lost track')
        revision = update.revision
      })
      controller.send('Count')
      // In two updates, the second of which adds to the first.
      await until('the page has the start', () => texts(page).join() === 'one ')
      end('more')
      // Until then it stays, however long that takes.
      await until('it broke off', () => texts(turn()).join() === 'one two ')
      await until('the page has it', () => texts(page).join() === 'one two ')
      end('go')
      await over()
      assert.deepEqual(texts(turn()), ['one two three'])
      await until('the page has it whole', () => texts(page).join() === 'one two three')
      await controller.dispose()
      const saved = await history.loadHistory(chat.file)
      assert.deepEqual(texts(saved?.turns.at(-1)), ['one two three'])
    },
  )

  await withClaude([], async (chat) => {
    // It breaks off again and again, after a message that's whole.
    assert.deepEqual(
      await shows(chat, [
        ...[ASKS, 'writes:a=First.', whole('a')],
        ...[ASKS, 'writes:b=I ', FAILS, 'writes:c=I s', FAILS, 'writes:d=I see.', whole('d')],
      ] as Act[]),
      ['First.', 'I see.'],
    )
    // One part whole, the next broken off: Claude goes on from there, so all of it stays.
    assert.deepEqual(
      await shows(chat, [
        ...[ASKS, 'writes:e=Whole. ', whole('e'), 'writes:e=Bro'],
        ...[ASKS, 'writes:f=ken.', whole('f')],
      ] as Act[]),
      ['Whole. Bro', 'ken.'],
    )
    // The same, should it say that it asks again.
    assert.deepEqual(
      await shows(chat, [
        ASKS,
        'writes:k=Whole. ',
        whole('k'),
        'writes:k=Bro',
        FAILS,
        'writes:l=ken.',
      ]),
      ['Whole. Bro', 'ken.'],
    )
    // From a Claude Code that doesn't say when it works, messages join: only the last one's words go.
    assert.deepEqual(
      await shows(chat, [
        ...[tells({ subtype: 'session_state_changed', state: 'idle' }), ASKS],
        ...['writes:m=First. ', whole('m'), ASKS, 'writes:n=I ', 'writes:n=s', FAILS],
        ...['writes:o=I see.', whole('o')],
      ] as Act[]),
      ['First. I see.'],
    )
    // Asking fails before it says anything more.
    assert.deepEqual(
      await shows(chat, [ASKS, 'writes:g=Done.', whole('g'), ASKS, FAILS, 'writes:h=And more.']),
      ['Done.', 'And more.'],
    )
    // It ends there: what there is stays, also as the next message is answered.
    assert.deepEqual(await shows(chat, [ASKS, 'writes:i=Half an', FAILS]), ['Half an'])
    assert.deepEqual(await shows(chat, [ASKS, 'writes:j=Another.']), ['Another.'])
    const { turns } = chat.controller.snapshot()
    assert.deepEqual(texts(turns.at(-2)), ['Half an'])
  })

  // A message in two places, as something else came in between, stays.
  const sends = (method: string, params: object): Step =>
    `sends:${JSON.stringify({ method, params })}`
  const word = (messageId: string, text: string) =>
    sends('session/update', {
      update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } },
    })
  const entries = [{ content: 'Count', status: 'pending', priority: 'medium' }]
  const plan = sends('session/update', { update: { sessionUpdate: 'plan', entries } })
  const fails = sends('_claude/sdkMessage', { message: { type: 'system', subtype: 'api_retry' } })
  const before = [word('a', 'one '), plan, word('a', 'two '), fails, word('b', 'one two')]
  await scene({ claude: { before } }, async ({ controller, over, turn }) => {
    controller.send('Count')
    await over()
    assert.deepEqual(texts(turn()), ['one ', 'two ', 'one two'])
  })

  // Stopped while it asks again.
  await withClaude([ASKS, 'writes:a=Half an', FAILS, 'wait:go', 'writes:b=x'], async (chat) => {
    chat.controller.send('Go')
    await until('it broke off', () => texts(chat.turn()).join() === 'Half an')
    await chat.controller.cancel()
    await chat.over()
    assert.deepEqual([chat.turn()?.status, texts(chat.turn())], ['cancelled', ['Half an']])
  })

  console.log('An answer that broke off passed.')
} finally {
  await cleanUp()
}
process.exit(0)
