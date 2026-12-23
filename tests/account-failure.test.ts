import { describe, expect, test } from 'bun:test'
import { accountFailure } from '../src/main/account-failure'
import { THIS_COMPUTER } from '../src/shared/platform'

const PROXY =
  'Couldn’t reach Gui accounts through your proxy. Check your proxy settings, then try again.'
const SECURE = `Couldn’t reach Gui accounts securely. A VPN or security app may be in the way, or ${THIS_COMPUTER}’s date may be wrong.`
const ANYTHING_ELSE = 'Couldn’t reach Gui accounts. Check your internet connection, then try again.'

/** What Gui says when Electron's `net.fetch` fails with one of Chromium's codes. */
const said = (code: string) => accountFailure(new Error(`net::${code}`)).message

describe('no answer from the account service', () => {
  test('no internet at all', () => {
    expect(said('ERR_INTERNET_DISCONNECTED')).toBe(
      'You’re offline. Connect to the internet, then try again.',
    )
  })

  test('the proxy: not there, refusing, asking for a sign-in, or set up wrong', () => {
    for (const code of [
      'ERR_PROXY_CONNECTION_FAILED',
      'ERR_TUNNEL_CONNECTION_FAILED',
      'ERR_PROXY_UNABLE_TO_CONNECT_TO_DESTINATION',
      'ERR_SOCKS_CONNECTION_FAILED',
      'ERR_SOCKS_CONNECTION_HOST_UNREACHABLE',
      'ERR_PROXY_AUTH_REQUESTED',
      'ERR_PROXY_AUTH_UNSUPPORTED',
      'ERR_UNEXPECTED_PROXY_AUTH',
      'ERR_MANDATORY_PROXY_CONFIGURATION_FAILED',
      'ERR_NO_SUPPORTED_PROXIES',
      'ERR_PAC_SCRIPT_FAILED',
      // The proxy's own certificate, not the service's.
      'ERR_PROXY_CERTIFICATE_INVALID',
    ])
      expect([code, said(code)]).toEqual([code, PROXY])
  })

  test('the secure connection: certificates and TLS', () => {
    for (const code of [
      'ERR_CERT_AUTHORITY_INVALID',
      'ERR_CERT_DATE_INVALID',
      'ERR_CERT_COMMON_NAME_INVALID',
      'ERR_CERTIFICATE_TRANSPARENCY_REQUIRED',
      'ERR_SSL_PROTOCOL_ERROR',
      'ERR_SSL_VERSION_OR_CIPHER_MISMATCH',
      'ERR_BAD_SSL_CLIENT_AUTH_CERT',
      'ERR_TLS13_DOWNGRADE_DETECTED',
      'ERR_ECH_NOT_NEGOTIATED',
    ])
      expect([code, said(code)]).toEqual([code, SECURE])
  })

  test('anything else is a connection to check', () => {
    for (const code of [
      'ERR_NAME_NOT_RESOLVED',
      'ERR_CONNECTION_REFUSED',
      'ERR_CONNECTION_RESET',
      'ERR_NETWORK_CHANGED',
      'ERR_EMPTY_RESPONSE',
      'ERR_CONTENT_LENGTH_MISMATCH',
      'ERR_SOMETHING_NEW',
    ])
      expect([code, said(code)]).toEqual([code, ANYTHING_ELSE])
    // Not Chromium's words: the time limit, a redirect refused, a page that isn't JSON.
    for (const error of [
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      new Error("Attempted to redirect, but redirect policy was 'error'"),
      new SyntaxError(`Unexpected token '<', "<!doctype "... is not valid JSON`),
      'no error at all',
    ])
      expect(accountFailure(error).message).toBe(ANYTHING_ELSE)
  })

  test('the error it came from is kept as the cause', () => {
    const error = new Error('net::ERR_CERT_DATE_INVALID')
    expect(accountFailure(error).cause).toBe(error)
  })
})
