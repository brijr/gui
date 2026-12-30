import { describe, expect, test } from 'bun:test'
import { crashFailure, loadFailure } from '../src/main/load-failure'

describe('preview load failures', () => {
  test('say what happened in plain words and keep the code for Details', () => {
    const failure = loadFailure('ERR_CONNECTION_REFUSED', 'http://localhost:5173/')
    expect(failure.message).toBe(
      'Nothing is answering at localhost:5173. Your app may have stopped or moved.',
    )
    expect(failure.detail).toBe('ERR_CONNECTION_REFUSED — http://localhost:5173/')
  })

  test('a dropped connection reads the same whatever the computer calls it', () => {
    for (const code of [
      'ERR_CONNECTION_RESET',
      'ERR_CONNECTION_CLOSED',
      'ERR_CONNECTION_ABORTED',
      'ERR_SOCKET_NOT_CONNECTED',
      'ERR_EMPTY_RESPONSE',
    ])
      expect(loadFailure(code, 'http://localhost:5173/').message).toBe(
        'localhost:5173 stopped answering. Your app may have restarted or stopped.',
      )
  })

  test('one Gui kept from opening says where the address must lead, and what to do', () => {
    const { message } = loadFailure('ERR_BLOCKED_BY_CLIENT', 'https://vm.test/')
    expect(message).toMatch(/^vm\.test doesn’t lead to .* or a virtual machine on it right now/)
    expect(message).toContain('Start what’s behind it, then try again.')
  })

  test('an unknown code still reads plainly', () => {
    expect(loadFailure('ERR_SOMETHING_NEW', 'https://example.com/a').message).toBe(
      'Couldn’t load example.com.',
    )
  })

  test('a crash names memory only when that was the reason', () => {
    expect(crashFailure('oom').message).toContain('ran out of memory')
    expect(crashFailure('crashed').message).toBe('The preview stopped unexpectedly.')
    expect(crashFailure('crashed').detail).toContain('crashed')
  })
})
