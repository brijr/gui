import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { once } from 'node:events'
import { type AddressInfo, createServer, type Server } from 'node:net'
import * as ports from '../src/main/ports'

/*
 * Which address the preview opens when another project's server may hold the same port, on
 * Linux: DevServer's own code over a /proc given by hand, with every look into a process and
 * every `ps` counted.
 */
const realPorts = { ...ports }
let reader: ports.ProcReader | null = null
let groups = new Map<number, number>()
let processReads: string[] = []
let groupLookups: number[][] = []

mock.module('../src/main/ports', () => ({
  ...realPorts,
  listenersOn: async (port: number, options?: { contested?: boolean }) =>
    reader
      ? realPorts.procListeners('all', { unowned: true, port, ...options, reader, self: 99 })
      : realPorts.listenersOn(port, options),
  processGroups: async (pids: number[]) => {
    if (!reader) return realPorts.processGroups(pids)
    // As the real one does, it starts no `ps` for nobody.
    if (pids.some((pid) => pid > 0)) groupLookups.push(pids)
    return new Map([...groups].filter(([pid]) => pids.includes(pid)))
  },
}))
afterAll(() => {
  mock.module('../src/main/ports', () => realPorts)
})

const { DevServer } = await import('../src/main/dev-server')

const V4_LOOPBACK = '0100007F'
const V4_ANY = '00000000'
const V6_LOOPBACK = '00000000000000000000000001000000'
const V6_ANY = '00000000000000000000000000000000'
const V6_MAPPED_LOOPBACK = '0000000000000000FFFF00000100007F'

/** A socket listening on port 3000, and the processes that hold it. */
interface Socket {
  address: string
  holders: number[]
}

/** /proc with these sockets, beside another port's that must never matter. */
function proc(sockets: Socket[], { net = true } = {}) {
  const all = [
    ...sockets.map((socket) => ({ ...socket, port: '0BB8' })),
    { address: V4_ANY, holders: [OTHERS], port: '1F90' },
  ]
  const lines = (v6: boolean) =>
    ['  sl  local_address rem_address   st']
      .concat(
        all.flatMap(({ address, port }, inode) =>
          address.length > 8 === v6
            ? `   0: ${address}:${port} 0:0000 0A 0:0 00:0 0 1000 0 ${inode + 100} 1`
            : [],
        ),
      )
      .join('\n')
  const denied = () => Promise.reject(new Error('EACCES'))
  reader = {
    readFile: (path) =>
      net && path.startsWith('/proc/net/tcp')
        ? Promise.resolve(lines(path.endsWith('6')))
        : denied(),
    readdir: (path) => {
      processReads.push(path)
      if (path === '/proc') return Promise.resolve(['net', ...[...groups.keys()].map(String)])
      const pid = Number(path.split('/')[2])
      return Promise.resolve(all.flatMap((s, i) => (s.holders.includes(pid) ? String(i) : [])))
    },
    readlink: (path) => {
      processReads.push(path)
      return Promise.resolve(`socket:[${Number(path.split('/')[4]) + 100}]`)
    },
  }
}

const OURS = 10
const WORKER = 11
const DETACHED = 12
const OTHERS = 20
const URL = 'http://localhost:3000/app?x=1'

const pinned = (url = URL) =>
  (
    new DevServer('/project') as unknown as {
      pinnedUrl(url: string, port: number, pid: number): Promise<string>
    }
  ).pinnedUrl(url, 3000, OURS)

beforeEach(() => {
  processReads = []
  groupLookups = []
  groups = new Map([
    [OURS, OURS],
    [WORKER, OURS],
    [DETACHED, DETACHED],
    [OTHERS, OTHERS],
  ])
  return () => {
    reader = null
  }
})

describe('the only socket on its port', () => {
  test.each([
    ['127.0.0.1', V4_LOOPBACK],
    ['0.0.0.0', V4_ANY],
    ['::1', V6_LOOPBACK],
    ['::', V6_ANY],
    ['::ffff:127.0.0.1', V6_MAPPED_LOOPBACK],
  ])('on %s, opens as it is without looking into any process', async (_name, address) => {
    proc([{ address, holders: [OURS] }])
    expect(await pinned()).toBe(URL)
    expect(processReads).toEqual([])
    expect(groupLookups).toEqual([])
  })

  test('nor when several processes share it, one of them in a group of its own', async () => {
    proc([{ address: V4_ANY, holders: [OURS, WORKER, DETACHED] }])
    expect(await pinned()).toBe(URL)
    expect(processReads).toEqual([])
  })
})

describe('two sockets on the port', () => {
  test("another project's on the other address family: ours is named by its own host", async () => {
    proc([
      { address: V6_LOOPBACK, holders: [OTHERS] },
      { address: V4_ANY, holders: [OURS] },
    ])
    expect(await pinned()).toBe('http://127.0.0.1:3000/app?x=1')
    proc([
      { address: V4_ANY, holders: [OTHERS] },
      { address: V6_LOOPBACK, holders: [OURS] },
    ])
    expect(await pinned()).toBe('http://[::1]:3000/app?x=1')
  })

  test("so it is when the other one's process can't be read", async () => {
    proc([
      { address: V6_LOOPBACK, holders: [] },
      { address: V4_LOOPBACK, holders: [OURS] },
    ])
    expect(await pinned()).toBe('http://127.0.0.1:3000/app?x=1')
  })

  test('both ours, or both on one address: opens as it is', async () => {
    proc([
      { address: V4_LOOPBACK, holders: [OURS] },
      { address: V6_LOOPBACK, holders: [WORKER] },
    ])
    expect(await pinned()).toBe(URL)
    expect(groupLookups).toHaveLength(1)
    proc([
      { address: V4_ANY, holders: [OURS] },
      { address: V4_ANY, holders: [WORKER] },
    ])
    expect(await pinned()).toBe(URL)
    expect(groupLookups).toHaveLength(2)
  })
})

test('nothing on the port, or no /proc/net to read: opens as it is', async () => {
  proc([])
  expect(await pinned()).toBe(URL)
  proc([{ address: V4_ANY, holders: [OURS] }], { net: false })
  expect(await pinned()).toBe(URL)
  expect(processReads).toEqual([])
  expect(groupLookups).toEqual([])
})

test.skipIf(process.platform !== 'linux')(
  'the real /proc tells one socket on a port from two',
  async () => {
    const servers: Server[] = []
    const serve = async (port: number, host: string) => {
      const server = createServer().listen(port, host)
      servers.push(server)
      await once(server, 'listening')
      return (server.address() as AddressInfo).port
    }
    try {
      const port = await serve(0, '127.0.0.1')
      const alone = { pid: process.pid, host: '127.0.0.1', port }
      expect(await realPorts.listenersOn(port)).toEqual([alone])
      expect(await realPorts.listenersOn(port, { contested: true })).toEqual([])
      await serve(port, '127.0.0.2')
      expect(await realPorts.listenersOn(port, { contested: true })).toHaveLength(2)
    } finally {
      for (const server of servers) server.close()
    }
  },
)
