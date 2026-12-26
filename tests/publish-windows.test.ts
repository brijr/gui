import { afterEach, beforeEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

// scripts/publish-windows.sh with a stand-in for curl, which keeps what is uploaded in a folder and
// a list of the names in order. The release workflow runs the script on Linux.
const skip = process.platform === 'win32'
const VERSION = '0.1.0-alpha.9'
const CURL = `#!/bin/sh
for last; do :; done
while [ $# -gt 0 ]; do
  case "$1" in
    -T) [ "\${last##*/}" != "$BREAK_AT" ] || exit 22
      cp "$2" "$BUCKET/\${last##*/}"; echo "\${last##*/}" >> "$BUCKET/log"; exit ;;
    -w) printf 206; exit ;;
  esac
  shift
done
cat "$BUCKET/\${last##*/}"
`

let home: string
let dist: string
let bucket: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gui-publish-'))
  dist = join(home, 'dist')
  bucket = join(home, 'bucket')
  mkdirSync(dist)
  mkdirSync(bucket)
  writeFileSync(join(home, 'curl'), CURL)
  chmodSync(join(home, 'curl'), 0o755)
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const installer = (arch: string, version = VERSION) => `Gui-${version}-${arch}-setup.exe`

/** What electron-builder writes for one processor: the feeds have the same names for both. */
function build(
  arch: string,
  version = VERSION,
  channels = ['alpha'],
  names = installer(arch, version),
) {
  rmSync(dist, { recursive: true, force: true })
  mkdirSync(dist)
  writeFileSync(join(dist, installer(arch, version)), arch)
  writeFileSync(join(dist, `${installer(arch, version)}.blockmap`), arch)
  for (const channel of channels) {
    writeFileSync(join(dist, `${channel}.yml`), `version: ${version}\nfiles:\n  - url: ${names}\n`)
  }
}

/** Runs the script for what `build` made; `breakAt` is a file whose upload fails. */
function publish(arch: string, version = VERSION, breakAt = '') {
  rmSync(join(bucket, 'log'), { force: true })
  const { status, stderr } = spawnSync(
    'sh',
    ['scripts/publish-windows.sh', dist, version, ...(arch === 'x64' ? [] : [arch])],
    {
      cwd: join(import.meta.dirname, '..'),
      encoding: 'utf8',
      env: {
        PATH: `${home}${delimiter}${process.env.PATH}`,
        BUCKET: bucket,
        BREAK_AT: breakAt,
        CLOUDFLARE_ACCOUNT_ID: 'x',
        R2_ACCESS_KEY_ID: 'x',
        R2_SECRET_ACCESS_KEY: 'x',
      },
    },
  )
  const log = join(bucket, 'log')
  return {
    status,
    stderr,
    uploads: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [],
  }
}

const inBucket = (name: string) => readFileSync(join(bucket, name), 'utf8')
const uploadsOf = (arch: string, feed: string) => [
  installer(arch),
  `${installer(arch)}.blockmap`,
  `Gui-alpha-${arch}-setup.exe`,
  feed,
]

test.skipIf(skip)(
  'x64 is published by itself, its feed last, and then ARM under its own names',
  () => {
    writeFileSync(join(bucket, 'alpha-mac.yml'), `version: ${VERSION}\n`)
    build('x64')
    expect(publish('x64')).toMatchObject({ status: 0, uploads: uploadsOf('x64', 'alpha.yml') })
    build('arm64')
    expect(publish('arm64')).toMatchObject({
      status: 0,
      uploads: uploadsOf('arm64', 'alpha-arm64.yml'),
    })
    expect(inBucket('alpha.yml')).toContain(installer('x64'))
    expect(inBucket('alpha-arm64.yml')).toContain(installer('arm64'))
  },
)

test.skipIf(skip)('ARM is never newer than x64', () => {
  // The Mac has this version already, and Windows for x64 is still on the one before.
  writeFileSync(join(bucket, 'alpha-mac.yml'), `version: ${VERSION}\n`)
  writeFileSync(join(bucket, 'alpha.yml'), 'version: 0.1.0-alpha.8\n')
  build('arm64')
  const { status, stderr, uploads } = publish('arm64')
  expect(status).toBe(1)
  expect(stderr).toContain('ARM follows')
  expect(uploads).toEqual([])
})

test.skipIf(skip)('an ARM release that breaks off changes no feed, and can be run again', () => {
  writeFileSync(join(bucket, 'alpha.yml'), `version: ${VERSION}\n`)
  writeFileSync(join(bucket, 'alpha-arm64.yml'), 'version: 0.1.0-alpha.8\n')
  build('arm64')
  for (const name of uploadsOf('arm64', 'alpha-arm64.yml')) {
    expect(publish('arm64', VERSION, name).status).toBe(1)
    expect(inBucket('alpha-arm64.yml')).toBe('version: 0.1.0-alpha.8\n')
  }
  expect(publish('arm64').status).toBe(0)
  expect(inBucket('alpha-arm64.yml')).toContain(installer('arm64'))
  expect(inBucket('alpha.yml')).toBe(`version: ${VERSION}\n`)
})

test.skipIf(skip)('a feed that names the other processor’s installer stops the release', () => {
  for (const [arch, other] of [
    ['x64', 'arm64'],
    ['arm64', 'x64'],
  ]) {
    writeFileSync(join(bucket, 'alpha-mac.yml'), `version: ${VERSION}\n`)
    writeFileSync(join(bucket, 'alpha.yml'), `version: ${VERSION}\n`)
    build(arch, VERSION, ['alpha'], installer(other))
    const { status, stderr, uploads } = publish(arch)
    expect(status).toBe(1)
    expect(stderr).toContain(`doesn't name ${installer(arch)}`)
    expect(uploads).toEqual([])
  }
})

test.skipIf(skip)('a stable release for ARM also moves its copies on alpha and beta', () => {
  writeFileSync(join(bucket, 'latest.yml'), 'version: 1.0.0\n')
  build('arm64', '1.0.0', ['latest', 'alpha', 'beta'])
  const { status, uploads } = publish('arm64', '1.0.0')
  expect(status).toBe(0)
  expect(uploads).toContain('Gui-arm64-setup.exe')
  expect(uploads.slice(-3).sort()).toEqual([
    'alpha-arm64.yml',
    'beta-arm64.yml',
    'latest-arm64.yml',
  ])
})
