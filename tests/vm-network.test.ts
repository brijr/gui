import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { Socket } from 'node:dgram'
import type { AddressInfo } from 'node:net'
import { type NetworkInterfaceInfo, networkInterfaces } from 'node:os'
import { createServer, type Server } from 'node:tls'
import { certificate } from '../e2e/helpers/named-site'
import { certificateAt, certificateIn, isPrivateAddress, onVmNetwork } from '../src/main/vm-network'
import { IS_MAC, IS_WINDOWS } from '../src/shared/platform'

// Which addresses are a virtual machine's on this computer. The networks and the system's word on
// the way to an address are made up, as in `computer` below; only `certificateAt` is asked for real.

type Networks = Record<string, { address: string; bits: number; mac?: string }[]>

/** A computer with these networks; `way`: its own address on the way to another one. */
function computer(networks: Networks, way: (ip: string) => string | Error) {
  const asked: string[] = []
  const listed = Object.fromEntries(
    Object.entries(networks).map(([name, at]) => [
      name,
      at.map(
        ({ address, bits, mac = '3e:22:fb:00:00:64' }) =>
          ({ address, cidr: `${address}/${bits}`, mac }) as NetworkInterfaceInfo,
      ),
    ]),
  )
  const on = (ip: string) =>
    onVmNetwork(ip, {
      networks: () => listed,
      way: async (to) => {
        asked.push(to)
        const from = way(to)
        if (from instanceof Error) throw from
        return from
      },
    })
  return { on, asked }
}

const [WIFI, MACHINES, OTHERS, UNKNOWN] = IS_MAC
  ? [
      'en0',
      'bridge100',
      ['bridge101', 'vnic0', 'vmnet8', 'vboxnet0'],
      ['bridge0', 'bridge1', 'en7'],
    ]
  : IS_WINDOWS
    ? [
        'Wi-Fi',
        'vEthernet (WSL (Hyper-V firewall))',
        ['vEthernet (WSL)', 'vEthernet (Default Switch)', 'VMware Network Adapter VMnet8'],
        // Those a user makes, which may share the real network
        ['vEthernet (External)', 'vEthernet (WSL Bridge)', 'Ethernet 2'],
      ]
    : [
        'wlan0',
        'virbr0',
        ['docker0', 'br-0123456789ab', 'vboxnet0', 'vmnet8', 'mpqemubr0', 'lxdbr0'],
        ['br0', 'br-lan', 'eth0', 'tailscale0'],
      ]

const HOME = { [WIFI]: [{ address: '192.168.1.5', bits: 24 }] }
const WITH_MACHINES = { ...HOME, [MACHINES]: [{ address: '192.168.64.1', bits: 24 }] }

describe('an address on a network inside this computer', () => {
  test('is a machine’s, when the way there goes through that network', async () => {
    const { on } = computer(WITH_MACHINES, () => '192.168.64.1')
    for (const ip of ['192.168.64.3', '192.168.64.254']) expect(await on(ip), ip).toBe(true)
  })

  // https://docs.orbstack.dev/docker/network, https://kb.parallels.com/4948, results of `ifconfig`
  test('whatever tool made it, as each gives its addresses', async () => {
    for (const [from, bits, to] of [
      ['10.211.55.2', 24, '10.211.55.3'],
      ['10.37.129.2', 24, '10.37.129.3'],
      ['172.16.145.1', 24, '172.16.145.128'],
      ['172.30.96.1', 20, '172.30.98.229'],
      ['192.168.56.1', 24, '192.168.56.56'],
      ['192.168.139.3', 23, '192.168.138.2'],
      ['198.19.249.3', 24, '198.19.249.204'],
      ['fd07:b51a:cc66::3', 64, 'fd07:b51a:cc66::5'],
    ] as const)
      for (const name of [MACHINES, ...OTHERS]) {
        const { on } = computer({ ...HOME, [name]: [{ address: from, bits }] }, () => from)
        expect(await on(to), `${to} on ${name}`).toBe(true)
      }
    const mac = '0a:00:27:00:00:0b'
    const box = { 'Ethernet 3': [{ address: '192.168.56.1', bits: 24, mac }] }
    expect(await computer({ ...HOME, ...box }, () => '192.168.56.1').on('192.168.56.56')).toBe(true)
  })

  test('isn’t a machine’s on the real network, or one Gui doesn’t know', async () => {
    const { on, asked } = computer(WITH_MACHINES, () => '192.168.1.5')
    // The router, another computer, a machine that shares the network (bridged)
    for (const ip of ['192.168.1.1', '192.168.1.20', '192.168.65.3', '10.0.0.4'])
      expect(await on(ip), ip).toBe(false)
    for (const name of UNKNOWN) {
      const other = computer(
        { [name]: [{ address: '192.168.64.1', bits: 24 }] },
        () => '192.168.64.1',
      )
      expect(await other.on('192.168.64.3'), name).toBe(false)
    }
    // Asking the system for the way has macOS ask the user about the local network.
    expect(asked).toEqual([])
  })

  // On a real one, `bridge101` is 192.168.147.1, and the way there comes from 192.168.147.1.
  test('nor when it’s this computer’s own, on that network or another', async () => {
    const six = { address: 'fd07:b51a:cc66:0:a617:db5e:ab7:e9f1', bits: 64 }
    const { on, asked } = computer(
      {
        ...HOME,
        [MACHINES]: [{ address: '192.168.64.1', bits: 24 }, six],
        lo: [{ address: '127.0.0.1', bits: 8 }],
        tunnel: [{ address: '2606:4700::5', bits: 64 }],
      },
      (ip) => ip,
    )
    for (const ip of [
      '192.168.64.1',
      '::ffff:192.168.64.1',
      six.address,
      'fd07:b51a:cc66:0000:a617:db5e:0ab7:e9f1',
      '192.168.1.5',
      '127.0.0.1',
      '2606:4700::5',
    ])
      expect(await on(ip), ip).toBe('itself')
    expect(asked).toEqual([])
  })

  // The address a machine had at home: in a café it's a stranger's, once the machine is off.
  test('nor once its network is gone', async () => {
    const cafe = { [WIFI]: [{ address: '192.168.64.77', bits: 24 }] }
    expect(await computer(cafe, () => '192.168.64.77').on('192.168.64.3')).toBe(false)
  })

  // A network can hand out a route of its own for the very address (DHCP's option 121).
  test('nor when the system would go there over the real network after all', async () => {
    const { on, asked } = computer(WITH_MACHINES, () => '192.168.1.5')
    expect(await on('192.168.64.3')).toBe(false)
    expect(asked).toEqual(['192.168.64.3'])
  })

  test('is never a public one, Tailscale’s, or one that needs no network', async () => {
    const all = {
      [MACHINES]: [
        { address: '1.1.1.1', bits: 0 },
        { address: '2606::2', bits: 0 },
      ],
    }
    const { on } = computer(all, () => '1.1.1.1')
    for (const ip of [
      '203.0.113.9',
      '8.8.8.8',
      '172.32.0.1',
      '100.64.0.10',
      '169.254.1.5',
      '198.18.0.5',
      '127.0.0.1',
      '0.0.0.0',
      '::1',
      'fe80::1',
      '2606:4700::1',
      'vm.test',
      '',
    ])
      expect(await on(ip), ip).toBe(false)
  })

  test('is told apart when the system lets nobody go there: macOS’s Local Network setting', async () => {
    const { on } = computer(WITH_MACHINES, () => new Error('EHOSTUNREACH'))
    expect(await on('192.168.64.3')).toBe(IS_MAC ? 'blocked' : false)
    expect(await on('192.168.1.20')).toBe(false)
  })

  // The real system's word, about this computer's own address, so that nothing is reached for. It
  // comes from that very address, which stands in for a tool's here.
  const mine = Object.values(networkInterfaces())
    .flatMap((at) => at ?? [])
    .find(({ address, family }) => family === 'IPv4' && isPrivateAddress(address))?.address
  test.skipIf(!mine)('the system says which way it would go', async () => {
    const ip = mine ?? ''
    const tools = ip.replace(/\d+$/, (last) => (last === '1' ? '2' : '1'))
    const networks = () => ({
      [MACHINES]: [{ address: tools, cidr: `${tools}/24`, mac: '' } as NetworkInterfaceInfo],
    })
    expect(await onVmNetwork(ip, { networks })).toBe(false)
    const { address } = Socket.prototype
    const said = spyOn(Socket.prototype, 'address').mockImplementation(function (this: Socket) {
      const found = address.call(this)
      return found.address === ip ? { ...found, address: tools } : found
    })
    try {
      expect(await onVmNetwork(ip, { networks })).toBe(true)
    } finally {
      said.mockRestore()
    }
  })
})

// Node.js gives a failed `connect` to its callback, if it has one, and raises no `error` then.
test('the system’s refusal is heard', async () => {
  const connect = spyOn(Socket.prototype, 'connect').mockImplementation(function (
    this: Socket,
    ...args: unknown[]
  ) {
    const error = Object.assign(new Error('connect EHOSTUNREACH'), { code: 'EHOSTUNREACH' })
    const callback = args.find((arg) => typeof arg === 'function')
    process.nextTick(() => (callback ? callback(error) : this.emit('error', error)))
  })
  try {
    const at = { address: '192.168.64.1', cidr: '192.168.64.1/24', mac: '' } as NetworkInterfaceInfo
    const found = await onVmNetwork('192.168.64.3', { networks: () => ({ [MACHINES]: [at] }) })
    expect(connect).toHaveBeenCalledTimes(1)
    expect(found).toBe(IS_MAC ? 'blocked' : false)
  } finally {
    connect.mockRestore()
  }
})

describe('the certificate a machine shows', () => {
  const servers: Server[] = []
  afterEach(() => {
    for (const server of servers.splice(0)) server.close()
  })
  async function serve(names: Record<string, { key: Buffer; cert: Buffer }>) {
    const [usual] = Object.values(names)
    const { createSecureContext } = await import('node:tls')
    const server = createServer({
      ...usual,
      SNICallback: (name, done) => done(null, createSecureContext(names[name] ?? usual)),
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return (server.address() as AddressInfo).port
  }

  test('is read for the very name, though nobody trusts it', async () => {
    const [usual, vm] = [certificate(['usual.test']), certificate(['vm.test'])]
    const port = await serve({ 'usual.test': usual, 'vm.test': vm })
    const [first, second] = [certificateIn(`${usual.cert}`), certificateIn(`${vm.cert}`)]
    expect(first).not.toBe(second)
    expect(await certificateAt('127.0.0.1', port, 'vm.test')).toBe(second)
    expect(await certificateAt('127.0.0.1', port, 'usual.test')).toBe(first)
    // A number has no name to ask for.
    expect(await certificateAt('127.0.0.1', port, '192.168.64.3')).toBe(first)
  })

  test('is none where nothing answers, or what does isn’t https', async () => {
    const { createServer: plain } = await import('node:net')
    const server = plain((socket) => socket.end('no'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    expect(await certificateAt('127.0.0.1', port, 'vm.test')).toBeNull()
    server.close()
    expect(await certificateAt('127.0.0.1', port, 'vm.test')).toBeNull()
    expect(certificateIn('nothing')).toBeNull()
  })
})
