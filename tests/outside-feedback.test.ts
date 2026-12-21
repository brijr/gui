import { describe, expect, test } from 'bun:test'
import { deliverFeedbackCallback, parseFeedbackCallbackUrl } from '../src/main/outside-feedback'

describe('outside-feedback security validation', () => {
  test('rejects *.ts.net feedbackUrl when Tailscale is disabled in Gui', () => {
    expect(() =>
      parseFeedbackCallbackUrl('https://peer.tail123.ts.net/hook', {
        tailscaleHost: null,
        ownPort: 29_417,
      }),
    ).toThrow(/Tailscale access/)
    expect(() =>
      parseFeedbackCallbackUrl('https://peer.tail123.ts.net/hook', { ownPort: 29_417 }),
    ).toThrow(/Tailscale access/)
  })

  test('allows same-tailnet *.ts.net and rejects foreign tailnets when Tailscale is enabled', () => {
    expect(
      parseFeedbackCallbackUrl('https://peer.tail123.ts.net/hook', {
        tailscaleHost: 'mac.tail123.ts.net',
        ownPort: 29_417,
      }),
    ).toEqual({
      url: 'https://peer.tail123.ts.net/hook',
      origin: 'https://peer.tail123.ts.net',
    })
    expect(() =>
      parseFeedbackCallbackUrl('https://peer.other.ts.net/hook', {
        tailscaleHost: 'mac.tail123.ts.net',
        ownPort: 29_417,
      }),
    ).toThrow(/tailnet/)
  })

  test('rejects feedback callback tokens containing CRLF or null bytes before fetch', async () => {
    const context = { tabId: 'tab-1', kind: 'project' as const, name: 'App' }
    const bad = await deliverFeedbackCallback(
      {
        url: 'http://127.0.0.1:9/hook',
        origin: 'http://127.0.0.1:9',
        token: 'abc\r\nX-Injected: 1',
      },
      context,
      [],
    )
    expect(bad).toEqual({ ok: false, error: 'Invalid feedback callback token.' })

    const withNull = await deliverFeedbackCallback(
      { url: 'http://127.0.0.1:9/hook', origin: 'http://127.0.0.1:9', token: 'abc\0def' },
      context,
      [],
    )
    expect(withNull).toEqual({ ok: false, error: 'Invalid feedback callback token.' })
  })
})
