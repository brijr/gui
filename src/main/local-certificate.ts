import type { App, Session } from 'electron'
import { isLoopbackAddress } from './own-names'

/** What Electron takes as an answer about a certificate: Chromium's own, or that it's good. */
const AS_CHROMIUM_SAYS = -3
const GOOD = 0

/** Chromium's errors about a certificate, and nothing else (net_error_list.h). */
const isCertificateError = (code: number) => code <= -200 && code > -300

/**
 * A host that is this computer whatever the hosts file, DNS or Chromium's memory say: Chromium
 * answers for these names itself, before it looks at any of them. Not `0.0.0.0`, nor a name that's
 * only mapped here (myapp.test), as that can lead somewhere else tomorrow (own-names.ts).
 */
export const isAlwaysHere = (host: string) =>
  host === 'localhost' || host.endsWith('.localhost') || isLoopbackAddress(host)

/** `url` is https at such an address: only a page's own session may take its certificate. */
export function isSecureHere(url: string | null | undefined): boolean {
  if (!url || !URL.canParse(url)) return false
  const { protocol, hostname } = new URL(url)
  return protocol === 'https:' && isAlwaysHere(hostname)
}

/**
 * Lets `session` load an app served over https at this computer's own addresses with a certificate
 * the system doesn't trust, as dev servers make for themselves (Vite's basic-ssl, Next.js's
 * --experimental-https, Angular, ASP.NET). A certificate says who answers at the other end, and
 * nobody but this computer can there. Any other host, and any certificate Chromium trusts, stay
 * Chromium's to judge, but for `vouches`.
 *
 * Asked once for each certificate and host, not for each request; Chromium keeps the answer.
 * It's the session's check rather than Electron's `certificate-error` event, which isn't asked
 * about service workers and has the page count as unsafe, so the app couldn't start one.
 *
 * `vouches`: a virtual machine on this computer that the user said has their app shows this very
 * certificate for that name (name-guard.ts); in the preview's session only.
 */
export function trustThisComputer(
  session: Pick<Session, 'setCertificateVerifyProc' | 'resolveProxy'>,
  vouches: (name: string, pem: string) => Promise<boolean> = async () => false,
) {
  session.setCertificateVerifyProc(({ hostname, errorCode, certificate }, callback) => {
    if (!isCertificateError(errorCode)) return callback(AS_CHROMIUM_SAYS)
    const good = isAlwaysHere(hostname)
      ? goesStraight(session, hostname)
      : vouches(hostname, certificate.data)
    good.then(
      (yes) => callback(yes ? GOOD : AS_CHROMIUM_SAYS),
      () => callback(AS_CHROMIUM_SAYS),
    )
  })
}

/**
 * Looks again at a certificate that `session` was told no about before. Chromium keeps an answer for
 * up to half an hour, and nothing makes it ask anew: a machine's page opened as a website, say, and
 * then called the user's own app. Only Electron's event is left then, with the very same question
 * (`vouches`). Such a page works but for its service workers, until Gui is opened again.
 */
export function trustAfterRefusal(
  app: Pick<App, 'on'>,
  session: Session,
  vouches: (name: string, pem: string) => Promise<boolean>,
) {
  app.on('certificate-error', (event, contents, url, _error, certificate, callback) => {
    if (contents.session !== session || !URL.canParse(url)) return
    event.preventDefault()
    vouches(new URL(url).hostname, certificate.data).then(callback, () => callback(false))
  })
}

/**
 * No proxy stands between: at a proxy on another computer, `localhost` is that computer. Chromium
 * leaves these addresses out of every proxy unless told not to (`<-loopback>`, which Windows'
 * settings can have). Web sockets can have a proxy of their own.
 */
async function goesStraight(session: Pick<Session, 'resolveProxy'>, hostname: string) {
  const host = hostname.includes(':') ? `[${hostname.replace(/^\[|\]$/g, '')}]` : hostname
  const proxies = await Promise.all(
    ['https', 'wss'].map((scheme) => session.resolveProxy(`${scheme}://${host}/`)),
  )
  return proxies.every((proxy) => proxy.trim() === 'DIRECT')
}
