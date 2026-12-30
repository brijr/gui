import { describe, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { App, Session } from 'electron'
import {
  isAlwaysHere,
  isSecureHere,
  trustAfterRefusal,
  trustThisComputer,
} from '../src/main/local-certificate'

type Verify = NonNullable<Parameters<Session['setCertificateVerifyProc']>[0]>

// net_error_list.h
const OK = 0
const AUTHORITY_INVALID = -202
const NAME_INVALID = -200
const EXPIRED = -201
const CONNECTION_RESET = -101
const ABORTED = -3
/** What Electron makes of the answers */
const GOOD = 0
const AS_CHROMIUM_SAYS = -3

/** A session that takes the check, and says which proxy each address goes through. */
function checked(
  proxy: (url: string) => Promise<string> = async () => 'DIRECT',
  vouches?: Parameters<typeof trustThisComputer>[1],
) {
  const asked: string[] = []
  let verify: Verify | null = null
  const session: Parameters<typeof trustThisComputer>[0] = {
    setCertificateVerifyProc: (proc) => {
      verify = proc
    },
    resolveProxy: (url) => {
      asked.push(url)
      return proxy(url)
    },
  }
  trustThisComputer(session, vouches)
  const answer = (hostname: string, errorCode = AUTHORITY_INVALID) =>
    new Promise<number>((resolve) =>
      verify?.(
        { hostname, errorCode, certificate: { data: `of ${hostname}` } } as Parameters<Verify>[0],
        resolve,
      ),
    )
  return { answer, asked }
}

const HERE = ['localhost', 'app.localhost', 'a.b.localhost', '127.0.0.1', '127.8.9.10', '::1']
const ELSEWHERE = [
  'myapp.test',
  'example.com',
  'localhost.example.com',
  'notlocalhost',
  'localhost.localdomain',
  '.localhost.example.com',
  '127.0.0.1.example.com',
  '128.0.0.1',
  '192.168.1.20',
  '10.0.0.1',
  '0.0.0.0',
  '100.64.0.1',
  '::',
  '::2',
  'fe80::1',
  'devbox.tail1234.ts.net',
  '',
]

describe('a certificate the system doesn’t trust', () => {
  test('is taken at this computer’s own addresses', async () => {
    for (const host of [...HERE, '[::1]']) expect(await checked().answer(host), host).toBe(GOOD)
  })

  test('whatever is wrong with it: its maker, its name, its date', async () => {
    for (const error of [AUTHORITY_INVALID, NAME_INVALID, EXPIRED])
      expect(await checked().answer('localhost', error)).toBe(GOOD)
  })

  test('is refused anywhere else, a name that’s only mapped here included', async () => {
    for (const host of ELSEWHERE) {
      const { answer, asked } = checked()
      expect(await answer(host), host).toBe(AS_CHROMIUM_SAYS)
      expect(asked).toEqual([])
    }
  })

  test('is refused where a proxy answers for these addresses', async () => {
    const through = (scheme: string) => async (url: string) =>
      url.startsWith(`${scheme}:`) ? 'PROXY proxy.corp:8080' : 'DIRECT'
    for (const scheme of ['https', 'wss'])
      expect(await checked(through(scheme)).answer('localhost'), scheme).toBe(AS_CHROMIUM_SAYS)
    expect(await checked(async () => 'PROXY a:1; DIRECT').answer('::1')).toBe(AS_CHROMIUM_SAYS)
    expect(await checked(async () => '').answer('localhost')).toBe(AS_CHROMIUM_SAYS)
    const broken = checked(() => Promise.reject(new Error('gone')))
    expect(await broken.answer('localhost')).toBe(AS_CHROMIUM_SAYS)
  })

  // Whether the machine shows that very certificate: own-names.test.ts.
  test('is taken for a name when the app in a virtual machine is vouched for', async () => {
    const seen: string[] = []
    const vouches = async (name: string, pem: string) => {
      seen.push(`${name} ${pem}`)
      return name === 'vm.test'
    }
    const { answer } = checked(undefined, vouches)
    expect(await answer('vm.test')).toBe(GOOD)
    expect(await answer('other.test')).toBe(AS_CHROMIUM_SAYS)
    expect(seen).toEqual(['vm.test of vm.test', 'other.test of other.test'])
    // One the system trusts, or other trouble, isn't looked at; nor is one when that goes wrong.
    expect(await answer('vm.test', OK)).toBe(AS_CHROMIUM_SAYS)
    expect(await answer('vm.test', CONNECTION_RESET)).toBe(AS_CHROMIUM_SAYS)
    expect(seen).toHaveLength(2)
    const broken = checked(undefined, () => Promise.reject(new Error('gone')))
    expect(await broken.answer('vm.test')).toBe(AS_CHROMIUM_SAYS)
  })

  test('the proxy is asked about the very address', async () => {
    const { answer, asked } = checked()
    await answer('::1')
    await answer('app.localhost')
    expect(asked).toEqual([
      'https://[::1]/',
      'wss://[::1]/',
      'https://app.localhost/',
      'wss://app.localhost/',
    ])
  })
})

test('one Chromium trusts, and any other trouble, stays Chromium’s to judge', async () => {
  for (const host of [...HERE, 'example.com'])
    for (const code of [OK, CONNECTION_RESET, ABORTED, -300]) {
      const { answer, asked } = checked()
      expect(await answer(host, code), `${host} ${code}`).toBe(AS_CHROMIUM_SAYS)
      expect(asked).toEqual([])
    }
})

test('scripts are read through the page’s session only over https, and only here', () => {
  for (const host of ['localhost:5173', 'app.localhost', '127.0.0.1:1', '[::1]:3000']) {
    expect(isSecureHere(`https://${host}/a.js`), host).toBe(true)
    expect(isSecureHere(`http://${host}/a.js`), host).toBe(false)
  }
  for (const url of ['https://example.com/', 'https://localhost.example.com/', 'file:///a', 'no'])
    expect(isSecureHere(url), url).toBe(false)
  for (const nothing of [null, undefined, '']) expect(isSecureHere(nothing)).toBe(false)
  expect(isAlwaysHere('LOCALHOST.example.com')).toBe(false)
})

// Chromium keeps a refusal, and asks nobody again: e2e/app-names.spec.ts has it do so.
test('a certificate refused before the yes is looked at again, in the preview alone', async () => {
  const [preview, other] = [{}, {}] as Session[]
  const seen: string[] = []
  const app = new EventEmitter()
  trustAfterRefusal(app as unknown as App, preview as Session, async (name, pem) => {
    seen.push(`${name} ${pem}`)
    if (name === 'gone.test') throw new Error('gone')
    return name === 'vm.test'
  })
  /** What the page is told: `null` when it's left to Chromium, which refuses */
  const answer = (url: string, session?: Session) =>
    new Promise<boolean | null>((resolve) => {
      const event = { preventDefault: mock() }
      const about = [url, 'net::ERR_CERT_AUTHORITY_INVALID', { data: 'pem' }, resolve]
      app.emit('certificate-error', event, { session }, ...about)
      if (event.preventDefault.mock.calls.length === 0) resolve(null)
    })
  expect(await answer('https://vm.test:8443/app', preview)).toBe(true)
  expect(await answer('wss://vm.test/hmr', preview)).toBe(true)
  expect(await answer('https://example.com/', preview)).toBe(false)
  expect(await answer('https://gone.test/', preview)).toBe(false)
  expect(seen).toEqual(['vm.test pem', 'vm.test pem', 'example.com pem', 'gone.test pem'])
  expect(await answer('https://vm.test/', other)).toBeNull()
  expect(await answer('https://a%20b.example/', preview)).toBeNull()
  expect(seen).toHaveLength(4)
})
