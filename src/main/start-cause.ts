import { STOPPED_OUTSIDE } from '../shared/types'
import type { AppStartCause } from './analytics-queue'
import { isForOtherSystem } from './installed-packages'

/**
 * What the output of a start or an install says went wrong, in the words of the tools people's
 * apps start with. First match wins, by line and then by this order.
 */
const SIGNS: [AppStartCause, RegExp][] = [
  // Next.js 16, Astro 7, Vite 8.4
  ['already_running', /\bAnother (?:next|astro) (?:dev|preview) server is already running/i],
  ['already_running', /\bis another instance of next \w+ running/i],
  ['already_running', /\bFound another Vite (?:dev|preview) process for this project/],
  ['port_taken', /\bEADDRINUSE\b/],
  ['port_taken', /\bport \d+ is (?:already )?in use(?!.*, (?:trying|using)\b)/i],
  // Next.js, Vite, Astro, Angular, npm, pnpm, Yarn; then a package too new for the one it runs on
  ['old_node', /\bNode\.js version ".+" is required/],
  ['old_node', /\bVite requires Node\.js version/],
  ['old_node', /\bNode\.js v?\S+ is not supported by Astro/],
  ['old_node', /\bAngular CLI requires a minimum Node\.js version/],
  ['old_node', /\berror code EBADENGINE\b|\bERR_PNPM_UNSUPPORTED_ENGINE\b/],
  ['old_node', /\bThe engine "node" is incompatible with this module/],
  ['old_node', /\brequested module 'node:[\w/]+' does not provide an export/],
  ['old_node', /\bNo such built-in module: node:/],
  // A package, not a file of the project's own
  ['packages_missing', /\bCannot find (?:module|package) '(?![./]|[A-Za-z]:)/],
  ['packages_missing', /\bCould not resolve '(?![./])/],
  ['tool_missing', /\bcommand not found\b/],
  ['tool_missing', /\bis not recognized as an internal or external command\b/],
]

/** Every sign comes early in its line; past this is a minified bundle or a dump. */
const MAX_LINE = 1000

/** The cause a line of output names; null for any other line. */
export function causeOfLine(output: string): AppStartCause | null {
  const line = output.slice(0, MAX_LINE)
  if (isForOtherSystem(line)) return 'packages_missing'
  return SIGNS.find(([, sign]) => sign.test(line))?.[0] ?? null
}

/** `sign`: the first cause its output named (`causeOfLine`). `exitCode` is null when it never ran. */
export function causeOfExit(exitCode: number | null, sign: AppStartCause | null): AppStartCause {
  if (sign === 'already_running') return sign
  if (exitCode === 0) return 'ended_normally'
  if (exitCode !== null && STOPPED_OUTSIDE.includes(exitCode)) return 'stopped_outside'
  return sign ?? (exitCode === 127 ? 'tool_missing' : 'other')
}
