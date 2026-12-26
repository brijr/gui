import { expect, test } from 'bun:test'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const afterPack = createRequire(import.meta.url)('../scripts/after-pack.cjs') as (context: {
  electronPlatformName: string
  appOutDir: string
}) => Promise<void>

const mode = (path: string) => (lstatSync(path).mode & 0o7777).toString(8)

// Windows has no such permissions.
test.skipIf(process.platform === 'win32')(
  'only the owner can change the files of a Linux package',
  async () => {
    const base = mkdtempSync(join(tmpdir(), 'gui-after-pack-'))
    try {
      const app = join(base, 'linux-unpacked')
      const outside = join(base, 'outside')
      const files = { gui: 0o777, 'chrome-sandbox': 0o4777, 'locales/en.pak': 0o666, asar: 0o644 }
      mkdirSync(join(app, 'locales'), { recursive: true })
      for (const [name, bits] of Object.entries(files)) {
        writeFileSync(join(app, name), name)
        chmodSync(join(app, name), bits)
      }
      chmodSync(join(app, 'locales'), 0o777)
      writeFileSync(outside, '')
      chmodSync(outside, 0o666)
      symlinkSync(outside, join(app, 'link'))

      await afterPack({ electronPlatformName: 'darwin', appOutDir: app })
      expect(mode(join(app, 'gui'))).toBe('777')

      await afterPack({ electronPlatformName: 'linux', appOutDir: app })
      expect(mode(join(app, 'gui'))).toBe('755')
      expect(mode(join(app, 'chrome-sandbox'))).toBe('4755')
      expect(mode(join(app, 'locales'))).toBe('755')
      expect(mode(join(app, 'locales/en.pak'))).toBe('644')
      expect(mode(join(app, 'asar'))).toBe('644')
      // What a link points to isn't the package's.
      expect(mode(outside)).toBe('666')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  },
)
