import { expect, test } from 'bun:test'
import { channelEvent, claudeChannels } from '../src/main/channels'

test('only plugin channels are taken from the opt-in', () => {
  expect(
    claudeChannels('plugin:telegram@claude-plugins-official, server:webhook nonsense'),
  ).toEqual(['plugin:telegram@claude-plugins-official'])
  expect(claudeChannels('')).toEqual([])
})

test('a channel message and its end are read from the SDK messages', () => {
  const origin = { kind: 'channel', server: 'plugin:fakechat:fakechat' }
  const content = '<channel source="plugin:fakechat:fakechat" chat_id="web">\nhi there\n</channel>'
  expect(channelEvent({ message: { type: 'user', origin, message: { content } } })).toEqual({
    type: 'message',
    from: 'fakechat',
    text: 'hi there',
  })
  expect(channelEvent({ message: { type: 'result', origin, is_error: false } })).toEqual({
    type: 'done',
    failed: false,
  })
  expect(channelEvent({ message: { type: 'result' } })).toBeNull()
})
