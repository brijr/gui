import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { releases } from '../www/src/changelog'

// How Gui is packaged, released and announced. Each of these went wrong in a release once, and
// none of it shows before someone installs the result, so what went wrong is written down here.

const root = resolve(import.meta.dirname, '..')
const read = (file: string) => readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n')

// What electron-builder reads its own settings with.
const yaml = createRequire(join(root, 'node_modules/app-builder-lib/package.json'))('js-yaml') as {
  load(text: string): unknown
}

interface Settings {
  directories: { app: string }
  publish: { useMultipleRangeRequest: boolean }
  generateUpdatesFilesForAllChannels: boolean
  dmg: { sign: boolean }
  mac: { files: string[]; hardenedRuntime: boolean; signIgnore: string[]; entitlements: string }
  linux: { files: string[]; icon: string }
  win: { files: string[] }
}
const settings = yaml.load(read('electron-builder.yml')) as Settings

describe('what goes in the package', () => {
  // electron-builder adds "**/*", the whole repository, to a platform's list of exclusions alone.
  for (const platform of ['mac', 'linux', 'win'] as const)
    test(`${platform}: its list names a file, so the repository stays out`, () => {
      expect(settings[platform].files.some((pattern) => !pattern.startsWith('!'))).toBe(true)
    })

  test('the app is the repository’s root, not app/ or www/', () => {
    expect(settings.directories.app).toBe('.')
  })

  test('Linux has an icon of every size that its icon theme looks in', () => {
    const sizes = [16, 24, 32, 48, 64, 128, 256, 512]
    const folder = join(root, settings.linux.icon)
    expect(readdirSync(folder).sort()).toEqual(sizes.map((size) => `${size}x${size}.png`).sort())
    for (const size of sizes) {
      const png = readFileSync(join(folder, `${size}x${size}.png`))
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size])
    }
  })
})

describe('what Apple checks', () => {
  test('only code is signed: a signed data file fails notarization', () => {
    const ignored = settings.mac.signIgnore.map((pattern) => new RegExp(pattern))
    for (const file of ['a.pak', 'icudtl.dat', 'b.bin', 'c.nib', 'd.icns', 'app.asar', 'e.json'])
      expect([file, ignored.some((pattern) => pattern.test(file))]).toEqual([file, true])
    expect(ignored.some((pattern) => pattern.test('Contents/MacOS/Gui'))).toBe(false)
  })

  test('the disk image is signed', () => expect(settings.dmg.sign).toBe(true))

  test('commands in Gui may ask to control another app', () => {
    expect(settings.mac.hardenedRuntime).toBe(true)
    expect(read(settings.mac.entitlements)).toMatch(
      /<key>com\.apple\.security\.automation\.apple-events<\/key>\s*<true\/>/,
    )
  })
})

describe('what an installed copy updates from', () => {
  test('one byte range at a time, all that usegui.com answers', () => {
    expect(settings.publish.useMultipleRangeRequest).toBe(false)
  })

  test('a stable release reaches copies installed from an alpha', () => {
    expect(settings.generateUpdatesFilesForAllChannels).toBe(true)
  })

  // An AppImage with a version in its name renames itself when it updates, and a launcher then
  // points at a file that's gone.
  test('the Linux files on a GitHub Release have no version in their name', () => {
    const { jobs } = yaml.load(read('.github/workflows/release-linux.yml')) as {
      jobs: Record<string, { steps: { run?: string }[] }>
    }
    const runs = Object.values(jobs).flatMap((job) => job.steps.map((step) => step.run ?? ''))
    const uploads = runs.filter((run) => run.includes('gh release upload'))
    expect(uploads.length).toBeGreaterThan(0)
    for (const upload of uploads) expect(upload).not.toMatch(/dist\/\S*\.(AppImage|deb)/)
    const copy = runs.find((run) => run.includes('mkdir attach')) ?? ''
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own.
    expect(copy).toContain('"attach/Gui-${file#"dist/Gui-${TAG#v}-"}"')
  })

  test('Linux releases publish one at a time, whatever their tag', () => {
    const { concurrency } = yaml.load(read('.github/workflows/release-linux.yml')) as {
      concurrency: { group: string }
    }
    expect(concurrency.group).not.toContain('${{')
  })
})

describe('scripts/release.sh', () => {
  const script = read('scripts/release.sh')
  /** Each is there, and they come in this order. */
  const inOrder = (...steps: string[]) => {
    const places = steps.map((step) => script.indexOf(step))
    expect(places).not.toContain(-1)
    expect(places).toEqual(places.toSorted((a, b) => a - b))
  }

  test('finds out that its push would be refused before it builds', () => {
    inOrder('git merge-base --is-ancestor', 'bun run build')
  })

  test('starts from a clean install of what bun.lock says, before it commits, checks or builds', () => {
    inOrder(
      'for dir in . accounts www; do',
      'rm -rf "$dir/node_modules"',
      'GIT_CONFIG=/dev/null bun install --frozen-lockfile',
      'git commit',
      'bun run check',
      'bun run build',
    )
  })

  test('uploads only an app that has all its modules', () => {
    inOrder('bun run build', 'scripts/check-packaged-app.sh', '\nput "')
  })

  test('asks for one byte range, and reads the feed back, before it tags', () => {
    inOrder('-r 0-0', '"$feed" text/yaml', '"$body" | grep -qxF "version: $version"', 'git tag')
  })

  test('leaves work in progress on the site out of what has to be committed', () => {
    const looks = script.split('\n').filter((line) => line.includes('git status --porcelain'))
    expect(looks.length).toBeGreaterThan(0)
    for (const look of looks) expect(look).toContain("':!www'")
  })

  test('says why Apple refuses to notarize', () => {
    const ask = script.split('\n').find((line) => line.includes('notarytool history'))
    expect(ask).toContain('said=$(')
    expect(script).toContain('"$said"')
  })

  test('packages with Bun, never the Node.js of whoever runs it', () => {
    for (const file of ['package.json', 'scripts/release.sh', 'scripts/install-app.sh'])
      for (const line of read(file).split('\n'))
        if (/\belectron-builder --/.test(line))
          expect(line).toContain('bunx --bun electron-builder')
  })
})

describe('usegui.com’s changelog', () => {
  test('has the version this is', () => {
    const { version } = JSON.parse(read('package.json')) as { version: string }
    expect(releases.map((release) => release.version)).toContain(version)
  })

  test('each release has its changes, and none is dated after a newer one', () => {
    const dates = releases.map((release) => release.date)
    expect(dates).toEqual(dates.toSorted().reverse())
    for (const { version, date, changes } of releases) {
      expect(date).toMatch(/^\d{4}-\d\d-\d\d$/)
      expect([version, changes.length > 0]).toEqual([version, true])
    }
  })
})
