import { describe, expect, test } from 'bun:test'
import { replyText } from '../src/shared/reply-text'
import type { TurnItem } from '../src/shared/types'

describe('replyText', () => {
  test('joins the agent’s own text pieces in order, without steps or thinking', () => {
    const items = [
      { kind: 'text', id: 'a', text: 'Looking at the header.\n' },
      { kind: 'thought', id: 'b', text: 'Maybe the padding.' },
      { kind: 'text', id: 'c', text: '  Done: the **padding** is 24px now.' },
    ] as TurnItem[]
    expect(replyText(items)).toBe('Looking at the header.\n\nDone: the **padding** is 24px now.')
  })

  test('leaves out subagents’ text and empty pieces', () => {
    const items = [
      { kind: 'text', id: 'a', text: 'From a subagent', subagent: 's1' },
      { kind: 'text', id: 'b', text: '   ' },
      { kind: 'text', id: 'c', text: 'Mine' },
    ] as TurnItem[]
    expect(replyText(items)).toBe('Mine')
  })

  test('is empty when the agent wrote nothing', () => {
    expect(replyText([])).toBe('')
  })
})
