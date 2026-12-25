import { expect, test } from 'bun:test'
import { nextDevOrigin, sameLoopbackOrigin } from '../src/main/loopback'

test("a pinned preview's Next.js dev requests go as localhost", () => {
  const page = 'http://127.0.0.1:3000'
  expect(nextDevOrigin('ws://127.0.0.1:3000/_next/hmr?id=1', page, page, page)).toBe(
    'http://localhost:3000',
  )
  expect(nextDevOrigin('http://127.0.0.1:3000/_next/static/chunks/a.js', page, page, page)).toBe(
    'http://localhost:3000',
  )
  expect(
    nextDevOrigin('http://127.0.0.1:3000/__nextjs_original-stack-frames', page, page, page),
  ).toBe('http://localhost:3000')
  const v6 = 'http://[::1]:3000'
  expect(nextDevOrigin('http://[::1]:3000/docs/_next/hmr', v6, v6, v6)).toBe(
    'http://localhost:3000',
  )
  const tls = 'https://127.0.0.1:3000'
  expect(nextDevOrigin('wss://127.0.0.1:3000/_next/hmr', tls, tls, tls)).toBe(
    'https://localhost:3000',
  )
})

test('other requests keep their Origin', () => {
  const page = 'http://127.0.0.1:3000'
  // Server actions compare Origin with Host.
  expect(nextDevOrigin('http://127.0.0.1:3000/', page, page, page)).toBeNull()
  // Never another site's page, or another port.
  expect(
    nextDevOrigin('http://127.0.0.1:3000/_next/hmr', 'https://example.com', page, page),
  ).toBeNull()
  expect(
    nextDevOrigin('http://127.0.0.1:3000/_next/hmr', 'http://127.0.0.1:4000', page, page),
  ).toBeNull()
  // Never cross-scheme (including default ports 80 vs 443, or ws vs https / wss vs http).
  expect(
    nextDevOrigin(
      'https://127.0.0.1/_next/hmr',
      'http://127.0.0.1',
      'http://127.0.0.1',
      'http://127.0.0.1',
    ),
  ).toBeNull()
  expect(
    nextDevOrigin(
      'https://127.0.0.1:3000/_next/hmr',
      'http://127.0.0.1:3000',
      'http://127.0.0.1:3000',
      'http://127.0.0.1:3000',
    ),
  ).toBeNull()
  expect(nextDevOrigin('wss://127.0.0.1:3000/_next/hmr', page, page, page)).toBeNull()
  expect(
    nextDevOrigin(
      'ws://127.0.0.1:3000/_next/hmr',
      'https://127.0.0.1:3000',
      'https://127.0.0.1:3000',
      'https://127.0.0.1:3000',
    ),
  ).toBeNull()
  // Never when initiatorOrigin or the tab's expectedOrigin disagrees or is absent.
  expect(
    nextDevOrigin('http://127.0.0.1:3000/_next/hmr', page, 'https://example.com', page),
  ).toBeNull()
  expect(nextDevOrigin('http://127.0.0.1:3000/_next/hmr', page, undefined, page)).toBeNull()
  expect(
    nextDevOrigin('http://127.0.0.1:3000/_next/hmr', page, page, 'http://127.0.0.1:4000'),
  ).toBeNull()
  expect(nextDevOrigin('http://127.0.0.1:3000/_next/hmr', page, page, undefined)).toBeNull()
  // localhost needs nothing.
  expect(
    nextDevOrigin(
      'http://localhost:3000/_next/hmr',
      'http://localhost:3000',
      'http://localhost:3000',
      'http://localhost:3000',
    ),
  ).toBeNull()
  expect(nextDevOrigin('http://127.0.0.1:3000/_next/hmr', undefined, page, page)).toBeNull()
  expect(nextDevOrigin('http://127.0.0.1:3000/_next/hmr', 'null', page, page)).toBeNull()
})

test('equivalent loopback origins match only on the same scheme and port', () => {
  expect(
    sameLoopbackOrigin('http://localhost:4006/marketplace/funds', 'http://127.0.0.1:4006'),
  ).toBe(true)
  expect(sameLoopbackOrigin('http://127.0.0.1:4006', 'http://[::1]:4006/a?b=1')).toBe(true)
  expect(sameLoopbackOrigin('http://0.0.0.0:4006', 'http://localhost:4006')).toBe(true)
  expect(sameLoopbackOrigin('http://localhost:80', 'http://127.0.0.1')).toBe(true)
  expect(sameLoopbackOrigin('https://localhost:4006', 'https://127.0.0.1:4006')).toBe(true)
  expect(sameLoopbackOrigin('https://example.com', 'https://example.com/path')).toBe(true)

  // Different port, protocol, subdomain, host, or malformed input never match.
  expect(sameLoopbackOrigin('http://localhost:4006', 'http://127.0.0.1:3000')).toBe(false)
  expect(sameLoopbackOrigin('http://localhost:4006', 'https://127.0.0.1:4006')).toBe(false)
  expect(sameLoopbackOrigin('http://app.localhost:4006', 'http://localhost:4006')).toBe(false)
  expect(sameLoopbackOrigin('http://app.localhost:4006', 'http://other.localhost:4006')).toBe(false)
  expect(sameLoopbackOrigin('http://localhost:4006', 'https://example.com:4006')).toBe(false)
  expect(sameLoopbackOrigin('http://localhost:4006', 'not-a-url')).toBe(false)
  expect(sameLoopbackOrigin(null, 'http://localhost:4006')).toBe(false)
  expect(sameLoopbackOrigin('http://localhost:4006', undefined)).toBe(false)
})
