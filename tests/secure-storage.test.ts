import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  KEYRING_HELP,
  linuxPasswordStore,
  NO_KEYRING,
  secureStorageProblem,
  withoutPortalKey,
} from '../src/main/secure-storage'

const backend = (name: string) => () => name

describe('secureStorageProblem', () => {
  test('macOS needs only the Keychain', () => {
    expect(secureStorageProblem('darwin', true, backend('unknown'))).toBeNull()
    expect(secureStorageProblem('darwin', false, backend('unknown'))).toContain('system keychain')
  })

  test('Linux refuses the fixed-key basic_text store even when it reports available', () => {
    expect(secureStorageProblem('linux', true, backend('basic_text'))).toContain('keyring')
  })

  test('Linux refuses an unknown store or no encryption', () => {
    expect(secureStorageProblem('linux', true, backend('unknown'))).toContain('keyring')
    expect(secureStorageProblem('linux', false, backend('gnome_libsecret'))).toContain('keyring')
  })

  test('Linux with no keyring says, in one line, that the sign-in isn’t kept and where the help is', () => {
    for (const problem of [
      secureStorageProblem('linux', false, backend('gnome_libsecret')),
      secureStorageProblem('linux', true, backend('basic_text')),
      secureStorageProblem('linux', true, backend('unknown')),
    ]) {
      expect(problem).toBe(NO_KEYRING)
    }
    expect(NO_KEYRING).toContain('can’t keep you signed in without a keyring')
    expect(NO_KEYRING).toEndWith(`Help: ${KEYRING_HELP}`)
    expect(NO_KEYRING).not.toContain('\n')
    expect(secureStorageProblem('darwin', false, backend('unknown'))).not.toContain(KEYRING_HELP)
  })

  test('Linux accepts a real keyring', () => {
    for (const name of ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'])
      expect(secureStorageProblem('linux', true, backend(name))).toBeNull()
  })
})

describe('linuxPasswordStore', () => {
  const linux = (env: Record<string, string>, argv = ['/opt/Gui/gui']) =>
    linuxPasswordStore('linux', argv, env)

  test('desktops Chromium does not recognize use libsecret', () => {
    for (const desktop of ['Hyprland', 'sway', 'i3', 'niri', 'river', ''])
      expect(linux({ XDG_CURRENT_DESKTOP: desktop })).toBe('gnome-libsecret')
    expect(linux({})).toBe('gnome-libsecret')
  })

  test('GNOME-like desktops ask for the libsecret store Chromium would pick anyway', () => {
    for (const desktop of ['GNOME', 'ubuntu:GNOME', 'X-Cinnamon', 'XFCE'])
      expect(linux({ XDG_CURRENT_DESKTOP: desktop })).toBe('gnome-libsecret')
  })

  test('KDE keeps KWallet', () => {
    expect(linux({ XDG_CURRENT_DESKTOP: 'KDE', KDE_SESSION_VERSION: '6' })).toBeNull()
    expect(linux({ XDG_CURRENT_DESKTOP: 'foo:KDE' })).toBeNull()
    expect(linux({ DESKTOP_SESSION: 'kde-plasma' })).toBeNull()
    expect(linux({ KDE_FULL_SESSION: 'true' })).toBeNull()
  })

  test('a store the user chose wins', () => {
    const env = { XDG_CURRENT_DESKTOP: 'Hyprland' }
    expect(linux(env, ['gui', '--password-store=kwallet6'])).toBeNull()
    expect(linux(env, ['gui', '--password-store', 'basic'])).toBeNull()
  })

  test('macOS and Windows pass nothing', () => {
    expect(linuxPasswordStore('darwin', ['gui'], { XDG_CURRENT_DESKTOP: 'Hyprland' })).toBeNull()
    expect(linuxPasswordStore('win32', ['gui'], {})).toBeNull()
  })
})

describe('withoutPortalKey', () => {
  test('on Linux no page waits for a key from the desktop’s portal', () => {
    expect(withoutPortalKey('linux', '')).toBe('DbusSecretPortal')
  })

  test('features turned off already stay off', () => {
    expect(withoutPortalKey('linux', 'Vulkan,WaylandWpColorManagerV1')).toBe(
      'Vulkan,WaylandWpColorManagerV1,DbusSecretPortal',
    )
  })

  test('macOS and Windows pass nothing', () => {
    expect(withoutPortalKey('darwin', '')).toBeNull()
    expect(withoutPortalKey('win32', 'Vulkan')).toBeNull()
  })

  test('Gui passes it before Electron is ready', () => {
    const main = readFileSync('src/main/index.ts', 'utf8')
    const passed = main.indexOf("appendSwitch('disable-features', disabled)")
    expect(passed).toBeGreaterThan(0)
    expect(passed).toBeLessThan(main.indexOf('app.whenReady()'))
  })
})
