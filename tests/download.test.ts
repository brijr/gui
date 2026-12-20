import { describe, expect, test } from 'bun:test'
import { mayFetchPublicHttps } from '../src/main/download'

describe('redirects', () => {
  const may = (url: string, from: string | null = null) =>
    mayFetchPublicHttps(new URL(url), from === null ? null : new URL(from))

  test('the address given is the caller’s choice, over any scheme', () => {
    // A dev build's local test registry, and the pinned vendor URLs, ask as given.
    expect(may('http://127.0.0.1:5173/example/-/example-1.0.0.tgz')).toBe(true)
    expect(may('https://nodejs.org/dist/v22.0.0/node-v22.0.0-darwin-arm64.tar.gz')).toBe(true)
    expect(may('https://registry.npmjs.org/example/-/example-1.0.0.tgz')).toBe(true)
  })

  test('a redirect is public https or nothing', () => {
    const from = 'https://registry.npmjs.org/example/-/example-1.0.0.tgz'
    expect(may('https://storage.googleapis.com/example/example-1.0.0.tgz', from)).toBe(true)
    expect(may('https://nodejs.org:443/dist/v22.0.0/node.tar.gz', from)).toBe(true)

    const refused = [
      // A downgrade, or plain http to begin with.
      'http://storage.googleapis.com/example/example-1.0.0.tgz',
      // This machine and the local network, by name or by address.
      'https://localhost/example.tgz',
      'https://printer.local/example.tgz',
      'https://router/example.tgz',
      'https://127.0.0.1/example.tgz',
      'https://[::1]/example.tgz',
      'https://10.0.0.5/example.tgz',
      'https://172.16.0.5/example.tgz',
      'https://192.168.1.5/example.tgz',
      // Credentials or an odd port smuggled into the address.
      'https://user:pass@storage.googleapis.com/example.tgz',
      'https://storage.googleapis.com:8443/example.tgz',
    ]
    for (const url of refused) expect(may(url, from), url).toBe(false)
  })
})
