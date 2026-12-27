import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

// www/public/install.sh on made-up Linux computers: PATH holds only what each one has.

const script = readFileSync(resolve(import.meta.dirname, '../www/public/install.sh'), 'utf8')
const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true })
})

/** What every system has, as the script uses it. */
const BASICS = 'sh cat chmod cut grep head mkdir mktemp mv od readlink rm sed tr cp'.split(' ')
/** An AppImage with the icon electron-builder puts in it, which is all --appimage-extract finds. */
const APPIMAGE = `#!/bin/sh
icon=squashfs-root/usr/share/icons/hicolor/1024x1024/apps
mkdir -p $icon
echo icon >$icon/gui.png
`
/** Stands in for the download tools: the feed, or the AppImage. */
const SITE = `for url; do :; done
case $url in
  *.yml) echo 'version: 1.2.3' ;;
  *) out=
    while [ $# -gt 0 ]; do case $1 in -o | -O) out=$2 ;; esac; shift; done
    printf '%s' '${APPIMAGE}' >"$out" ;;
esac
echo "$url" >>"$HOME/asked"`

interface System {
  nixos?: boolean
  opensAppImages?: boolean
  /** Gui is installed and open: the version the site has, or an earlier one */
  running?: 'same' | 'older'
}

function install(has: string[], system: System = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gui-install-'))
  folders.push(home)
  const bin = join(home, 'bin')
  mkdirSync(bin)
  const data = join(home, '.local/share')
  const app = join(data, 'gui/Gui.AppImage')
  const proc = join(home, 'proc')
  if (system.running) {
    mkdirSync(join(data, 'gui'), { recursive: true })
    writeFileSync(app, system.running === 'same' ? APPIMAGE : 'an earlier one')
    mkdirSync(join(proc, '42'), { recursive: true })
    symlinkSync(app, join(proc, '42/exe'))
  }
  const command = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  for (const name of [...BASICS, ...has.filter((tool) => tool === 'cmp')]) {
    const path = (process.env.PATH ?? '')
      .split(delimiter)
      .map((folder) => join(folder, name))
      .find((file) => existsSync(file))
    if (!path) throw new Error(`This computer has no ${name}.`)
    symlinkSync(path, join(bin, name))
  }
  command('uname', 'if [ "$1" = -m ]; then echo x86_64; else echo Linux; fi')
  for (const name of has) {
    if (name === 'cmp') continue
    command(name, name === 'curl' || name === 'wget' ? SITE : `echo ${name} >>"$HOME/ran"`)
  }
  // The two places it looks at outside PATH.
  const etc = join(home, 'NIXOS')
  const formats = join(home, 'binfmt')
  if (system.nixos) writeFileSync(etc, '')
  mkdirSync(formats)
  if (system.opensAppImages) writeFileSync(join(formats, 'appimage_type_2'), '')
  const path = join(home, 'install.sh')
  writeFileSync(
    path,
    script
      .replace('/etc/NIXOS', etc)
      .replace('/proc/sys/fs/binfmt_misc', formats)
      .replace('/proc/[0-9]', `${proc}/[0-9]`),
  )
  const run = spawnSync(join(bin, 'sh'), [path], {
    env: { HOME: home, PATH: bin, TMPDIR: home },
    encoding: 'utf8',
  })
  return {
    code: run.status,
    said: run.stdout.trim().split('\n'),
    failed: run.stderr.trim(),
    installed: existsSync(join(home, '.local/share/gui/Gui.AppImage')),
    left: existsSync(join(home, '.local')) ? readdirSync(join(home, '.local/share')) : [],
    asked: existsSync(join(home, 'asked')),
    /** Icon sizes it added for app launchers. */
    icons: existsSync(join(data, 'icons/hicolor')) ? readdirSync(join(data, 'icons/hicolor')) : [],
    /** Package managers and sudo it ran, which must be none. */
    ran: existsSync(join(home, 'ran')),
  }
}

const OPEN = 'pen it from your app launcher, or run: ~/.local/share/gui/Gui.AppImage'

// The script is for Linux and Mac shells.
const it = test.skipIf(process.platform === 'win32')

for (const tool of ['curl', 'wget']) {
  it(`installs with ${tool} alone, and says only how to open Gui`, () => {
    const result = install([tool, 'fusermount3', 'apt-get'])
    expect(result).toMatchObject({ code: 0, installed: true, ran: false })
    expect(result.said.slice(0, 2)).toEqual(['Installed Gui 1.2.3.', `O${OPEN}`])
    expect(result.said.join('\n')).not.toContain('FUSE')
  })
}

// Launchers only look in the sizes hicolor's index.theme lists, which end at 512.
it('puts the icon where app launchers look for it', () => {
  expect(install(['curl', 'fusermount3']).icons).toEqual(['512x512'])
})

it('asks to restart an open Gui only when it put another version there', () => {
  const restart = 'Restart Gui to use the new version.'
  const has = ['curl', 'fusermount3', 'cmp']
  expect(install(has, { running: 'older' }).said).toContain(restart)
  expect(install(has, { running: 'same' }).said).not.toContain(restart)
})

it('says what to install when there is neither curl nor wget', () => {
  const result = install(['fusermount3'])
  expect(result).toMatchObject({ code: 1, installed: false, left: [] })
  expect(result.failed).toBe('Gui was not installed: install curl or wget, then run this again.')
})

for (const [manager, command] of [
  ['apt-get', 'sudo apt install fuse3'],
  ['dnf', 'sudo dnf install fuse3'],
  ['pacman', 'sudo pacman -S fuse3'],
  ['zypper', 'sudo zypper install fuse3'],
] as const) {
  it(`without FUSE, gives the ${manager} step before how to open Gui, and doesn't run it`, () => {
    const result = install(['curl', 'sudo', manager])
    expect(result).toMatchObject({ code: 0, installed: true, ran: false })
    expect(result.said.slice(0, 3)).toEqual([
      'Installed Gui 1.2.3.',
      `First install FUSE, which Gui needs to open: ${command}`,
      `Then o${OPEN}`,
    ])
  })
}

it('names the package where it knows no command for it', () => {
  expect(install(['curl']).said.slice(1, 3)).toEqual([
    'First install the fuse3 package, which Gui needs to open.',
    `Then o${OPEN}`,
  ])
})

it('counts FUSE 2’s helper as FUSE', () => {
  expect(install(['curl', 'fusermount', 'apt-get']).said[1]).toBe(`O${OPEN}`)
})

it('stops on NixOS before it downloads anything, with the command that opens Gui there', () => {
  const result = install(['curl', 'fusermount3'], { nixos: true })
  expect(result).toMatchObject({ code: 1, installed: false, asked: false, left: [] })
  expect(result.failed).toBe(
    "Gui was not installed: NixOS can't open an AppImage by itself. To open Gui, run: nix-shell -p appimage-run curl --run 'curl -fLO https://usegui.com/download/Gui-x86_64.AppImage && appimage-run Gui-x86_64.AppImage'",
  )
})

it('installs on a NixOS that is set up to open AppImages', () => {
  const result = install(['curl', 'fusermount3'], { nixos: true, opensAppImages: true })
  expect(result).toMatchObject({ code: 0, installed: true })
})
