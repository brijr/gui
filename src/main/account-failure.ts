import { THIS_COMPUTER } from '../shared/platform'

/**
 * Why Gui got no answer from its account service, in plain words, by what Chromium calls the
 * error (`net::ERR_…`). Its names for one kind of trouble share a word, so they're told apart
 * by that rather than listed (net/base/net_error_list.h has them all). The error itself stays
 * as the `cause`.
 */
export function accountFailure(error: unknown): Error {
  const code = /\bnet::(ERR_\w+)/.exec(String(error))?.[1] ?? ''
  const say = (message: string) => new Error(message, { cause: error })
  if (code === 'ERR_INTERNET_DISCONNECTED')
    return say('You’re offline. Connect to the internet, then try again.')
  // Before certificates, as a proxy's own can be refused too (ERR_PROXY_CERTIFICATE_INVALID).
  if (/PROXY|PROXIES|TUNNEL|SOCKS|_PAC_/.test(code))
    return say(
      'Couldn’t reach Gui accounts through your proxy. Check your proxy settings, then try again.',
    )
  if (/_CERT|_SSL_|_TLS|_ECH_/.test(code))
    return say(
      `Couldn’t reach Gui accounts securely. A VPN or security app may be in the way, or ${THIS_COMPUTER}’s date may be wrong.`,
    )
  return say('Couldn’t reach Gui accounts. Check your internet connection, then try again.')
}
