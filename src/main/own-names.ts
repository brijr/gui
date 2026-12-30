import { BlockList, isIP } from 'node:net'
import { THIS_COMPUTER } from '../shared/platform'
import { isLoopback } from './loopback'
import { isPrivateAddress, type OnVmNetwork } from './vm-network'

/**
 * Names on this computer for the user's own app. Laravel Herd, Valet, DDEV and people's own hosts
 * entries give a project an address such as https://myapp.test, served here by a proxy Gui didn't
 * start, or in a virtual machine (vm-network.ts), which may have only a number. Gui asks once per
 * address, on the window's own card, and keeps the answer for that project (name-answers.ts). A yes
 * counts for the exact name, over http and https on any port, and only while the name leads to what
 * the card said it does: this computer itself, or a virtual machine on it (name-guard.ts sees to
 * that for every request).
 */

/**
 * What the user said of a name: it's their own app, on this computer itself or in a virtual machine
 * on it (`own-vm`), or an outside website like any other.
 */
export type NameAnswer = 'own' | 'own-vm' | 'website'

export const isOwn = (said: string | undefined): said is 'own' | 'own-vm' =>
  said === 'own' || said === 'own-vm'

/** The names the user said are this project's own app; hosts as `URL.hostname` has them. */
export type OwnNames = Pick<ReadonlySet<string>, 'has'>

/** One host name: letters, digits, hyphens and underscores, with a letter in its last part. */
const NAME =
  /^(?:[a-z\d_](?:[a-z\d_-]{0,61}[a-z\d_])?\.)*(?=[^.]*[a-z])[a-z\d_](?:[a-z\d_-]{0,61}[a-z\d_])?$/

/**
 * The name in an http(s) address that Gui could ask about, or the number a virtual machine may have
 * (IPv4); null for one that's this computer's already (`localhost`), any other number, or an address
 * with a user name in it.
 */
export function nameIn(url: string | null | undefined): string | null {
  if (!url || isLoopback(url)) return null
  try {
    const { protocol, hostname, username, password } = new URL(url)
    if (!/^https?:$/.test(protocol) || username || password) return null
    if (isPrivateAddress(hostname)) return hostname
    return hostname.length <= 253 && NAME.test(hostname) ? hostname : null
  } catch {
    return null
  }
}

export function isOwnName(url: string | null | undefined, names: OwnNames | undefined): boolean {
  const name = names ? nameIn(url) : null
  return name !== null && names?.has(name) === true
}

const LOOPBACK = new BlockList()
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4')
LOOPBACK.addAddress('::1', 'ipv6')

/** `address` (an IP address, in brackets or not) is this computer itself. */
export function isLoopbackAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, '')
  const family = isIP(ip)
  return family !== 0 && LOOPBACK.check(ip, family === 4 ? 'ipv4' : 'ipv6')
}

/** How names are looked up: the preview's own session, so its pages get the same answer. */
export interface NameLookUp {
  /** Every address a name leads to; none, or a rejection, when it isn't found */
  addresses(name: string): Promise<string[]>
  /** The proxy a page there would go through, as Chromium says it: `DIRECT` for none */
  proxy(url: string): Promise<string>
  /** Whether an address is a virtual machine's on this computer (vm-network.ts) */
  vm(address: string): Promise<OnVmNetwork>
}

/**
 * Where a name leads right now. `address`: where on this computer, `vm`: in a virtual machine on it.
 * - `network`: to another computer nearby, or a virtual machine that's off or shares the network
 * - `blocked`: to a virtual machine that macOS doesn't let Gui reach
 * - `itself`: to an address this computer has on a network, or among others. Such an address can be
 *   another computer's tomorrow, and it's no virtual machine's either
 * - `moved`: here, but not to what it led to when the user said it's their app (name-guard.ts)
 */
export type NameLeads =
  | { to: 'here'; address: string; vm?: true }
  | {
      to: 'elsewhere' | 'network' | 'blocked' | 'itself' | 'moved' | 'proxy' | 'nowhere'
      address: null
    }

/**
 * Where `url`'s name leads right now, a web socket's too. Here only if every address it has is
 * loopback, or every one is a virtual machine's on this computer, and nothing stands between: a
 * proxy looks names up itself, so what it would open can't be told. It's asked for with the address
 * as it is, as a socket may go through one a page doesn't.
 */
export async function whereLeads(url: string, lookUp: NameLookUp): Promise<NameLeads> {
  const name = nameIn(url.replace(/^ws/i, 'http'))
  if (!name) return { to: 'elsewhere', address: null }
  const [found, proxy] = await Promise.all([
    isIP(name) ? [name] : lookUp.addresses(name).catch((): string[] => []),
    lookUp.proxy(url).catch(() => ''),
  ])
  if (proxy.trim() !== 'DIRECT') return { to: 'proxy', address: null }
  const [first] = found
  if (first === undefined) return { to: 'nowhere', address: null }
  if (found.every(isLoopbackAddress)) return { to: 'here', address: first }
  const vm = await Promise.all(found.map((address) => lookUp.vm(address)))
  if (vm.every((is) => is === true)) return { to: 'here', address: first, vm: true }
  // This computer's own name (`my-mac.local`) leads to every address it has, public ones too.
  const others = found.filter((_, at) => vm[at] !== 'itself')
  if (!others.every(isPrivateAddress)) return { to: 'elsewhere', address: null }
  if (others.length < found.length) return { to: 'itself', address: null }
  return { to: vm.includes(false) ? 'network' : 'blocked', address: null }
}

/** What's said of an address that can't be the app's, whatever is behind it. */
export const ADDRESS_MUST_BE = `The address must be on ${THIS_COMPUTER} or in a virtual machine on it, like http://localhost:3000.`

/** Why an address can't be the user's own app, for the user; '' when it can. */
export function nameRefusal(url: string, { to }: Pick<NameLeads, 'to'>): string {
  const name = nameIn(url) ?? url
  switch (to) {
    case 'here':
      return ''
    case 'nowhere':
      return `Couldn’t find ${name}. Check the address, and that the tool behind it (such as Herd or DDEV) is running.`
    case 'proxy':
      return `This address goes through a proxy, so Gui can’t tell whether ${name} is on ${THIS_COMPUTER}. Leave ${name} out of the proxy in your network settings.`
    case 'elsewhere':
      return `${ADDRESS_MUST_BE} ${name} leads somewhere else.`
    case 'network':
      return `The address must be on ${THIS_COMPUTER} or in a virtual machine on it. If ${name} is a virtual machine, start it and set its network to Shared or NAT, not Bridged.`
    case 'blocked':
      return `macOS keeps Gui from opening the address ${name}. Allow Gui in System Settings → Privacy & Security → Local Network, then try again.`
    case 'itself':
      return isIP(name)
        ? `${name} is ${THIS_COMPUTER}’s own address on a network. Use localhost instead, like http://localhost:3000.`
        : `${name} leads to ${THIS_COMPUTER}’s own address on a network. Have it lead to 127.0.0.1 only, or use localhost, like http://localhost:3000.`
    case 'moved':
      return `The address ${name} no longer leads where it did when you said it’s your app. Click Revoke next to it in Settings → Projects → App addresses, then open it again.`
  }
}
