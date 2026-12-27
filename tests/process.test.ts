import { describe, expect, test } from 'bun:test'
import { childEnv, endInput, execFile, scrubInheritedEnv } from '../src/main/process'

describe('child process env', () => {
  const signIns = Object.fromEntries(
    [
      'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CODE_USE_ANTHROPIC_AWS',
      'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_FOUNDRY',
      'CLAUDE_CODE_USE_MANTLE',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH',
      'CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH',
      'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
      'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
      'CLAUDE_CODE_SKIP_MANTLE_AUTH',
      'CLAUDE_CODE_SKIP_VERTEX_AUTH',
      'CLAUDE_CODE_CLIENT_CERT',
      'CLAUDE_CODE_CLIENT_KEY',
      'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
      'CODEX_ACCESS_TOKEN',
      'CODEX_CA_CERTIFICATE',
      'CODEX_HOME',
    ].map((name) => [name, 'made-up']),
  )
  const session = {
    CODEX_API_KEY: 'made-up',
    CLAUDE_CODE_SSE_PORT: '1',
    CLAUDE_CODE_MESSAGING_SOCKET: '/s',
    CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3',
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'x',
  }

  test('sign-ins set for the whole computer reach what Gui starts, session vars never do', () => {
    const env = scrubInheritedEnv({ PATH: '/usr/bin', ...signIns, ...session }, false)
    expect(env).toEqual({ PATH: '/usr/bin', ...signIns })
  })

  test.each([
    'AI_AGENT',
    'CLAUDECODE',
    'CLAUDE_CODE_ENTRYPOINT',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_CI',
    'CODEX_SANDBOX',
    'CODEX_THREAD_ID',
    'GEMINI_CLI',
  ])('started by another agent (%s), nothing of Claude Code’s or Codex’s gets through', (above) => {
    const env = { PATH: '/usr/bin', ...signIns, ...session, [above]: '1' }
    expect(scrubInheritedEnv(env, false)).toEqual({ PATH: '/usr/bin' })
  })

  test('spawn env drops session markers and Electron flags, keeps profile agent settings', () => {
    const env = childEnv(
      {
        PATH: '/usr/bin',
        CLAUDECODE: '1',
        CLAUDE_CODE_USE_BEDROCK: '1',
        ELECTRON_RUN_AS_NODE: '1',
      },
      { CODEX_PATH: '/opt/codex' },
      { browser: 'none' },
    )
    expect(env.PATH).toBe('/usr/bin')
    expect(env.CLAUDECODE).toBeUndefined()
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBe('1')
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(env.CODEX_PATH).toBe('/opt/codex')
    expect(env.BROWSER).toBe('none')
  })

  test("the profile's NODE_OPTIONS reach a project; Gui's own don't, nor Electron run as Node", () => {
    const profile = { NODE_OPTIONS: '--max-old-space-size=8192' }
    expect(childEnv(profile).NODE_OPTIONS).toBe('--max-old-space-size=8192')
    expect(childEnv(profile, { ELECTRON_RUN_AS_NODE: '1' }).NODE_OPTIONS).toBeUndefined()
    expect(scrubInheritedEnv(profile, false).NODE_OPTIONS).toBeUndefined()
    // No login shell there: what Gui has is what the user set.
    expect(scrubInheritedEnv(profile, true).NODE_OPTIONS).toBe('--max-old-space-size=8192')
    const saved = process.env.NODE_OPTIONS
    process.env.NODE_OPTIONS = '--inspect'
    try {
      expect(childEnv(process.env).NODE_OPTIONS).toBeUndefined()
    } finally {
      if (saved === undefined) delete process.env.NODE_OPTIONS
      else process.env.NODE_OPTIONS = saved
    }
  })

  test("what Electron's installer reads stays: where to download it from, and its cache", () => {
    const env = childEnv({
      ELECTRON_MIRROR: 'https://mirror.example/electron/',
      ELECTRON_CACHE: '/caches/electron',
      ELECTRON_ENABLE_LOGGING: '1',
    })
    expect(env).toMatchObject({
      ELECTRON_MIRROR: 'https://mirror.example/electron/',
      ELECTRON_CACHE: '/caches/electron',
    })
    expect(env.ELECTRON_ENABLE_LOGGING).toBeUndefined()
  })

  test('AppImage runtime env and mount paths reach neither children nor the login shell', () => {
    const mount = '/tmp/.mount_GuiAbc123'
    const appImage = {
      APPDIR: mount,
      APPIMAGE: '/home/me/Apps/Gui.AppImage',
      ARGV0: 'Gui.AppImage',
      OWD: '/home/me',
      PATH: `${mount}:${mount}/usr/sbin:/home/me/.local/share/mise/shims:/usr/bin`,
      LD_LIBRARY_PATH: `${mount}/usr/lib`,
      XDG_DATA_DIRS: `${mount}/usr/share/:/usr/share/gnome:/usr/local/share/:/usr/share/`,
      GSETTINGS_SCHEMA_DIR: `${mount}/usr/share/glib-2.0/schemas:/opt/schemas`,
      HOME: '/home/me',
    }
    for (const env of [childEnv(appImage), scrubInheritedEnv(appImage)]) {
      expect(env.APPDIR).toBeUndefined()
      expect(env.APPIMAGE).toBeUndefined()
      expect(env.ARGV0).toBeUndefined()
      expect(env.OWD).toBeUndefined()
      expect(env.PATH).toBe('/home/me/.local/share/mise/shims:/usr/bin')
      expect(env.LD_LIBRARY_PATH).toBeUndefined()
      expect(env.XDG_DATA_DIRS).toBe('/usr/share/gnome:/usr/local/share/:/usr/share/')
      expect(env.GSETTINGS_SCHEMA_DIR).toBe('/opt/schemas')
      expect(env.HOME).toBe('/home/me')
    }
    // Gui's own env keeps them: updates and the CLI read APPIMAGE.
    expect(appImage.APPIMAGE).toBe('/home/me/Apps/Gui.AppImage')
  })

  test('without an AppImage mount, path lists are left alone', () => {
    const env = childEnv({
      PATH: '/tmp/.mount_x:/usr/bin',
      LD_LIBRARY_PATH: '/opt/lib',
      ARGV0: 'x',
    })
    expect(env.PATH).toBe('/tmp/.mount_x:/usr/bin')
    expect(env.LD_LIBRARY_PATH).toBe('/opt/lib')
    expect(env.ARGV0).toBeUndefined()
  })

  test('sign-in spawn does not block the browser', () => {
    const env = childEnv({ PATH: '/usr/bin' }, {}, { browser: false })
    expect(env.BROWSER).toBeUndefined()
  })

  test('questions no one can answer are switched off where asked, never over the user’s own answer', () => {
    const off = {
      NUXT_TELEMETRY_DISABLED: '1',
      NG_CLI_ANALYTICS: 'false',
      COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    }
    expect(childEnv({ PATH: '/usr/bin' }, {}, { questions: 'none' })).toMatchObject(off)
    // A terminal of the user's own, an agent, a sign-in: as they are.
    expect(childEnv({ PATH: '/usr/bin' }, {}, { windows: false })).toEqual({ PATH: '/usr/bin' })

    const own = { NG_CLI_ANALYTICS: 'true', NUXT_TELEMETRY_DISABLED: '' }
    expect(childEnv(own, {}, { questions: 'none' })).toMatchObject({ ...off, ...own })
    // Windows takes a name in any case for the same one; a Unix app doesn't.
    const lower = { ng_cli_analytics: 'true' }
    const windows = childEnv(lower, {}, { questions: 'none', windows: true })
    expect(windows).toMatchObject(lower)
    expect(windows.NG_CLI_ANALYTICS).toBeUndefined()
  })

  test('Windows children always set NoDefaultCurrentDirectoryInExePath=1', () => {
    expect(
      childEnv({ Path: 'C:\\Windows' }, {}, { windows: true }).NoDefaultCurrentDirectoryInExePath,
    ).toBe('1')
    expect(
      childEnv({ PATH: '/usr/bin' }, {}, { windows: false }).NoDefaultCurrentDirectoryInExePath,
    ).toBeUndefined()
  })
})

describe('endInput', () => {
  test('a child that exits without reading its stdin is not an uncaught EPIPE', async () => {
    const uncaught: unknown[] = []
    const onUncaught = (error: unknown) => uncaught.push(error)
    process.on('uncaughtException', onUncaught)
    try {
      const exited = new Promise<void>((resolve) => {
        const child = execFile(process.execPath, ['-e', ''], { timeout: 10_000 }, () => resolve())
        // Far more than a pipe buffer holds, so the write is still going when the child exits.
        endInput(child, 'x'.repeat(8 * 1024 * 1024))
      })
      await exited
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
    }
  })
})
