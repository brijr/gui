import { expect, mock, spyOn, test } from 'bun:test'
import {
  captureUrl,
  isPrivateIp,
  isPublicHost,
  navigationTarget,
  standInWebsite,
} from '../src/main/public-address'

test('private, loopback, link-local and reserved addresses are not public', () => {
  for (const ip of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '[::1]',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '::ffff:a00:1',
    '::ffff:0:7f00:1',
    '[::ffff:0:7f00:1]',
    '::ffff:0:a9fe:a9fe',
    '64:ff9b::a00:1',
    '0:0:0:0:0:0:0:1',
    '0:0:0:0:0:ffff:7f00:1',
    '0:0:0:0:0:0:a00:1',
    '2002:c0a8:101::1',
    '2001:0:4136:e378::1',
    'fe80::1%en0',
  ])
    expect(isPrivateIp(ip)).toBe(true)
  for (const ip of [
    '8.8.8.8',
    '172.32.0.1',
    '93.184.215.14',
    '2606:4700::6810:84e5',
    '2606:4700:0:0:0:0:6810:84e5',
    '2002:808:808::1',
  ])
    expect(isPrivateIp(ip)).toBe(false)
})

test('hosts are public only when every address they resolve to is', async () => {
  const dns = (table: Record<string, string[]>) => async (host: string) => {
    const found = table[host]
    if (!found) throw new Error('ENOTFOUND')
    return found
  }
  const resolve = dns({
    'example.com': ['93.184.215.14', '2606:2800:21f::1'],
    'rebind.example': ['93.184.215.14', '127.0.0.1'],
    'intranet.example': ['10.0.0.5'],
  })
  expect(await isPublicHost('example.com', resolve)).toBe(true)
  expect(await isPublicHost('rebind.example', resolve)).toBe(false)
  expect(await isPublicHost('intranet.example', resolve)).toBe(false)
  expect(await isPublicHost('missing.example', resolve)).toBe(false)
  // Local names never reach DNS.
  for (const host of ['localhost', 'app.localhost', 'printer.local', 'nas', 'db.internal'])
    expect(await isPublicHost(host, resolve)).toBe(false)
  expect(await isPublicHost('127.0.0.1', resolve)).toBe(false)
  expect(await isPublicHost('[::1]', resolve)).toBe(false)
  expect(await isPublicHost('[::ffff:0:7f00:1]', resolve)).toBe(false)
  expect(await isPublicHost('8.8.8.8', resolve)).toBe(true)
})

test('capture addresses are http(s), with https assumed, including host:port', () => {
  expect(captureUrl('stripe.com').toString()).toBe('https://stripe.com/')
  expect(captureUrl(' example.com:8080/pricing ').toString()).toBe(
    'https://example.com:8080/pricing',
  )
  expect(captureUrl('localhost:3000').hostname).toBe('localhost')
  expect(captureUrl('http://example.com').protocol).toBe('http:')
  for (const bad of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
    'chrome://gpu',
  ])
    expect(() => captureUrl(bad)).toThrow('Only http and https')
})

test("paths and the app's own addresses stay on the app; full addresses elsewhere are websites", () => {
  const app = 'http://localhost:5173'
  const target = (input: string) => {
    const { kind, url } = navigationTarget(input, app)
    return `${kind} ${url}`
  }
  expect(target('/pricing')).toBe('app http://localhost:5173/pricing')
  expect(target('pricing?plan=pro')).toBe('app http://localhost:5173/pricing?plan=pro')
  expect(target('http://localhost:5173/settings')).toBe('app http://localhost:5173/settings')
  expect(target('https://linear.app')).toBe('website https://linear.app/')
  expect(target(' https://stripe.com/checkout ')).toBe('website https://stripe.com/checkout')
  // Another port on this machine is not the app; it opens only if it's public (it isn't).
  expect(target('http://localhost:3000')).toBe('website http://localhost:3000/')
  // Without loopback aliasing (remote/canvas tabs), 127.0.0.1 is distinct from localhost.
  expect(navigationTarget('http://127.0.0.1:5173/settings', app).kind).toBe('website')
})

test('local navigationTarget treats loopback aliases on the same port as the app and preserves the active alias', () => {
  const app = 'http://127.0.0.1:4006'
  const options = {
    matchLoopbackAliases: true,
    currentUrl: 'http://localhost:4006/dashboard',
  }
  const target = (input: string, opts = options) => {
    const { kind, url } = navigationTarget(input, app, opts)
    return `${kind} ${url}`
  }

  expect(target('/marketplace/funds')).toBe('app http://localhost:4006/marketplace/funds')
  expect(target('marketplace/funds?tab=all')).toBe(
    'app http://localhost:4006/marketplace/funds?tab=all',
  )
  expect(target('http://localhost:4006/settings')).toBe('app http://localhost:4006/settings')
  expect(target('http://127.0.0.1:4006/settings')).toBe('app http://127.0.0.1:4006/settings')
  expect(target('http://[::1]:4006/settings')).toBe('app http://[::1]:4006/settings')
  expect(target('/funds', { matchLoopbackAliases: true, currentUrl: 'https://linear.app/' })).toBe(
    'app http://127.0.0.1:4006/funds',
  )

  expect(target('http://localhost:3000/')).toBe('website http://localhost:3000/')
  expect(target('https://localhost:4006/')).toBe('website https://localhost:4006/')
  expect(target('http://app.localhost:4006/')).toBe('website http://app.localhost:4006/')
})

test('only http and https open, and a path needs the dev server', () => {
  for (const input of [
    'file:///etc/passwd',
    'chrome://settings',
    'javascript:alert(1)',
    'data:text/html,hi',
  ])
    expect(() => navigationTarget(input, 'http://localhost:5173')).toThrow('Only http and https')
  expect(() => navigationTarget('/pricing', null)).toThrow('dev server is not running')
  expect(navigationTarget('https://linear.app', null).kind).toBe('website')
})

test('the stand-in website is for tests only: never in a packaged app, and only a .test name', () => {
  expect(standInWebsite('shop.gui-e2e.test=4321', false)).toEqual({
    host: 'shop.gui-e2e.test',
    port: 4321,
  })
  expect(standInWebsite('shop.gui-e2e.test=4321', true)).toBeNull()
  expect(standInWebsite(undefined, false)).toBeNull()
  for (const value of [
    'linear.app=443',
    'localhost=80',
    'shop.test=0',
    'shop.test=70000',
    'shop.test',
  ])
    expect(standInWebsite(value, false)).toBeNull()
})

test('after a change of network, names are asked of the new name servers', async () => {
  const real = { ...(await import('node:dns/promises')) }
  // What the computer is set to now; a Resolver reads it once, when it's made.
  let computer = ['10.0.0.1', '10.0.0.2']
  const asked: string[] = []
  class Resolver {
    static made = 0
    servers = computer
    id = ++Resolver.made
    getServers() {
      return [...this.servers]
    }
    async resolve4(host: string) {
      asked.push(`${host} ${this.id} ${this.servers}`)
      // Like the real one: a server that didn't answer goes to the end of the list.
      this.servers = [...this.servers.slice(1), ...this.servers.slice(0, 1)]
      return ['93.184.215.14']
    }
    async resolve6(): Promise<string[]> {
      throw new Error('ENODATA')
    }
  }
  mock.module('node:dns/promises', () => ({ ...real, Resolver }))
  let now = 5000
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  try {
    const path = '../src/main/public-address?network-change'
    const fresh = (await import(path)) as typeof import('../src/main/public-address')
    const askedFor = async (host: string) => {
      asked.length = 0
      expect(await fresh.isPublicHost(host)).toBe(true)
      const [, id, servers] = asked[0]?.split(' ') ?? []
      return { id, servers }
    }
    const first = await askedFor('one.example.com')
    expect(first.servers).toBe('10.0.0.1,10.0.0.2')
    now += 2000
    // The same network keeps the one that knows which server doesn't answer.
    expect(await askedFor('two.example.com')).toEqual({
      id: first.id,
      servers: '10.0.0.2,10.0.0.1',
    })
    computer = ['192.168.1.1']
    now += 2000
    const moved = await askedFor('three.example.com')
    expect(moved.servers).toBe('192.168.1.1')
    expect(moved.id).not.toBe(first.id)
    // A page's many names read the computer's setting once.
    const made = Resolver.made
    await Promise.all(['a', 'b', 'c'].map((name) => fresh.isPublicHost(`${name}.example.com`)))
    expect(Resolver.made).toBe(made)
    now += 2000
    expect((await askedFor('four.example.com')).id).toBe(moved.id)
  } finally {
    clock.mockRestore()
    mock.module('node:dns/promises', () => real)
  }
})
