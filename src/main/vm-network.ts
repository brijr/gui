import { X509Certificate } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { connect } from 'node:tls'
import { IS_MAC, IS_WINDOWS } from '../shared/platform'

/**
 * Virtual machines and containers on this computer (Parallels, VMware, VirtualBox, UTM, Multipass,
 * Lima, OrbStack, Docker on Linux, WSL). Their tools make a network inside this computer, which no
 * other computer is on: an app at an address there is as close as one at `localhost`. A machine
 * that shares the real network ("bridged") isn't: at the same address in a café is a stranger's.
 */

/** The addresses such tools give out. Never a public one, whatever a network says of itself. */
const PRIVATE = new BlockList()
PRIVATE.addSubnet('10.0.0.0', 8, 'ipv4')
PRIVATE.addSubnet('172.16.0.0', 12, 'ipv4')
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4')
// OrbStack's machines, and the range its docs give for containers when 192.168 is taken.
PRIVATE.addSubnet('198.19.192.0', 18, 'ipv4')
PRIVATE.addSubnet('fc00::', 7, 'ipv6')

/**
 * What the system calls the networks those tools make. On macOS nearly all of them have Apple's
 * vmnet make it (`bridge100` and up; `bridge0` is Thunderbolt's), the others are from before that.
 * One that isn't known here is taken for the real network, so its addresses are refused.
 */
const MADE_FOR_MACHINES = IS_MAC
  ? /^(bridge1\d\d|vnic\d+|vmnet\d+|vboxnet\d+)$/
  : IS_WINDOWS
    ? /^(vEthernet \((WSL( \(Hyper-V firewall\))?|Default Switch)\)|VMware Network Adapter VMnet\d+)$/
    : /^(virbr\d+|vboxnet\d+|vmnet\d+|docker0|br-[\da-f]{12}|podman\d+|lxdbr\d+|incusbr\d+|mpqemubr\d+)$/
/** VirtualBox's own adapters, which Windows may call `Ethernet 3` */
const VIRTUALBOX = '0a:00:27:'

const familyOf = (ip: string) => (isIP(ip) === 6 ? 'ipv6' : 'ipv4')

/** `ip`, without brackets, is private: the only kind Gui asks about (own-names.ts). */
export const isPrivateAddress = (ip: string) => isIP(ip) !== 0 && PRIVATE.check(ip, familyOf(ip))

/**
 * This computer's own address on the way to `ip`, as the system picks it. Nothing is sent, but
 * macOS counts it as reaching for the local network, which it asks the user about once.
 */
function wayTo(ip: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createSocket(isIP(ip) === 6 ? 'udp6' : 'udp4')
    const close = () => socket.close()
    socket.once('error', (error) => {
      close()
      reject(error)
    })
    // As an event: a callback would also get the error, in place of the `error` event.
    socket.once('connect', () => {
      const { address } = socket.address()
      close()
      resolve(address)
    })
    // The port doesn't matter (9: discard).
    socket.connect(9, ip)
  })
}

/**
 * - `blocked`: it's on one, but macOS doesn't let Gui reach it
 * - `itself`: it's an address of this computer's own, on that or any other network
 */
export type OnVmNetwork = boolean | 'blocked' | 'itself'

/**
 * Whether `address` is on a network inside this computer, and is reached through it right now. The
 * second part is the system's word: a café's network can hand out a route of its own for an address
 * that belongs to a machine here, and once the machine is off, its address leads out there too.
 *
 * This computer has an address of its own on such a network too (192.168.64.1, say). What answers
 * there is on this computer itself, as at 127.0.0.1, so it's never a machine's.
 */
export async function onVmNetwork(
  address: string,
  { networks = networkInterfaces, way = wayTo } = {},
): Promise<OnVmNetwork> {
  const ip = address.replace(/^\[|\]$/g, '')
  if (isIP(ip) === 0) return false
  const family = familyOf(ip)
  const all = Object.entries(networks())
  const own = new BlockList()
  for (const [, at = []] of all)
    for (const { address } of at) if (isIP(address)) own.addAddress(address, familyOf(address))
  if (own.check(ip, family)) return 'itself'
  if (!isPrivateAddress(ip)) return false
  // First what asks nobody: macOS's question must only come up for a machine's address.
  const network = all.find(
    ([name, at = []]) =>
      at.some(({ mac }) => MADE_FOR_MACHINES.test(name) || mac.startsWith(VIRTUALBOX)) &&
      at.some(({ cidr }) => {
        const [from = '', bits] = cidr?.split('/') ?? []
        if (isIP(from) === 0 || familyOf(from) !== family) return false
        const subnet = new BlockList()
        subnet.addSubnet(from, Number(bits), family)
        return subnet.check(ip, family)
      }),
  )
  if (!network) return false
  try {
    const from = await way(ip)
    return network[1]?.some((at) => at.address === from) ?? false
  } catch {
    return IS_MAC ? 'blocked' : false
  }
}

const CERTIFICATE_WAIT_MS = 3000

/**
 * The certificate that whoever is at `address` shows for `name`, asked directly, as its SHA-256.
 * Nothing else is sent or read. Null when there's none.
 */
export function certificateAt(address: string, port: number, name: string): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = connect({
      host: address,
      port,
      // It's only looked at here, never trusted: whoever asks compares it.
      rejectUnauthorized: false,
      ...(isIP(name) ? {} : { servername: name }),
    })
    const done = (certificate: string | null) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(certificate)
    }
    const timer = setTimeout(() => done(null), CERTIFICATE_WAIT_MS)
    socket.once('error', () => done(null))
    socket.once('close', () => done(null))
    socket.once('secureConnect', () => done(socket.getPeerCertificate().fingerprint256 ?? null))
  })
}

/** The same of a certificate as text (PEM); null when it can't be read. */
export function certificateIn(pem: string): string | null {
  try {
    return new X509Certificate(pem).fingerprint256
  } catch {
    return null
  }
}
