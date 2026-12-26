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
    -T) cp "$2" "$BUCKET/\${last##*/}"; echo "\${last##*/}" >> "$BUCKET/log"; exit ;;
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

/** What electron-builder writes for both processors, with the feeds of `channels` */
function build(version: string, channels: string[]) {
  for (const arch of ['x64', 'arm64']) {
    const name = `Gui-${version}-${arch}-setup.exe`
    writeFileSync(join(dist, name), arch)
    writeFileSync(join(dist, `${name}.blockmap`), arch)
    for (const channel of channels) {
      writeFileSync(
        join(dist, `${channel}${arch === 'x64' ? '' : '-arm64'}.yml`),
        `version: ${version}\nfiles:\n  - url: ${name}\n    sha512: x\npath: ${name}\nsha512: x\n`,
      )
    }
  }
  writeFileSync(join(bucket, `${channels[0]}-mac.yml`), `version: ${version}\n`)
}

function publish(version: string) {
  const { status, stderr } = spawnSync('sh', ['scripts/publish-windows.sh', dist, version], {
    cwd: join(import.meta.dirname, '..'),
    encoding: 'utf8',
    env: {
      PATH: `${home}${delimiter}${process.env.PATH}`,
      BUCKET: bucket,
      CLOUDFLARE_ACCOUNT_ID: 'x',
      R2_ACCESS_KEY_ID: 'x',
      R2_SECRET_ACCESS_KEY: 'x',
    },
  })
  const log = join(bucket, 'log')
  return {
    status,
    stderr,
    uploads: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [],
  }
}

test.skipIf(skip)('a Windows release uploads both processors, and the feeds last', () => {
  build(VERSION, ['alpha'])
  const { status, uploads } = publish(VERSION)
  expect(status).toBe(0)
  expect(uploads).toEqual([
    `Gui-${VERSION}-x64-setup.exe`,
    `Gui-${VERSION}-x64-setup.exe.blockmap`,
    `Gui-${VERSION}-arm64-setup.exe`,
    `Gui-${VERSION}-arm64-setup.exe.blockmap`,
    'Gui-alpha-x64-setup.exe',
    'Gui-alpha-arm64-setup.exe',
    'alpha-arm64.yml',
    'alpha.yml',
  ])
  expect(readFileSync(join(bucket, 'Gui-alpha-arm64-setup.exe'), 'utf8')).toBe('arm64')
  expect(readFileSync(join(bucket, 'Gui-alpha-x64-setup.exe'), 'utf8')).toBe('x64')
})

test.skipIf(skip)('a stable Windows release also moves the copies on alpha and beta', () => {
  build('1.0.0', ['latest', 'alpha', 'beta'])
  const { status, uploads } = publish('1.0.0')
  expect(status).toBe(0)
  expect(uploads).toContain('Gui-x64-setup.exe')
  expect(uploads).toContain('Gui-arm64-setup.exe')
  expect(uploads.slice(-6).sort()).toEqual([
    'alpha-arm64.yml',
    'alpha.yml',
    'beta-arm64.yml',
    'beta.yml',
    'latest-arm64.yml',
    'latest.yml',
  ])
})

test.skipIf(skip)('a feed that names the other processor’s installer stops the release', () => {
  for (const [feed, other] of [
    ['alpha.yml', 'arm64'],
    ['alpha-arm64.yml', 'x64'],
  ]) {
    build(VERSION, ['alpha'])
    const file = join(dist, feed)
    // Beside its own, and in its place.
    const own = readFileSync(file, 'utf8')
    for (const text of [
      own.replace('files:\n', `files:\n  - url: Gui-${VERSION}-${other}-setup.exe\n`),
      own.replaceAll(/Gui-.*\.exe/g, `Gui-${VERSION}-${other}-setup.exe`),
    ]) {
      writeFileSync(file, text)
      const { status, stderr, uploads } = publish(VERSION)
      expect(status).toBe(1)
      expect(stderr).toContain(feed)
      expect(uploads).toEqual([])
    }
  }
})
