#!/usr/bin/env bun
// Builds src/renderer/src/app/ghostty-vt.wasm, the drawer terminals' engine: ghostty-web 0.4.0's
// own source, built with Zig's ReleaseSafe in place of the ReleaseSmall it's published with, and
// a few lines changed (CHANGES). A terminal wraps its lines again when it's resized, and that code
// goes wrong with some of them (many links, accents apart from their letter, a hundred colors):
// as published, it then never returns, and the window with it (coder/ghostty-web#240). Built
// safe, most of it goes right; what doesn't throws, and the terminal is made again (terminal.ts,
// `fitToElement`).
//
// Run it only to change the version: `bun scripts/build-ghostty.ts`, on Linux with git and xz.
// On a Mac: docker run --rm -v "$PWD":/gui -w /gui oven/bun:1 sh -c \
//   'apt-get update && apt-get install -y git xz-utils ca-certificates && bun scripts/build-ghostty.ts'
// Everything it fetches is pinned, so it gives the same file anywhere.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const GHOSTTY_WEB = '0.4.0'
const COMMIT = '9e4e126d89ac3537d2b2ebec075849851566de9f'
const ZIG = '0.15.2'
const ZIG_SHA256: Record<string, string> = {
  x64: '02aa270f183da276e5b5920b1dac44a63f1a49e55050ebde3aecc9eb82f93239',
  arm64: '958ed7d1e00d0ea76590d27666efbf7a932281b3d7ba0c6b01b0ff26498f667f',
}
export const WASM = join(import.meta.dirname, '../src/renderer/src/app/ghostty-vt.wasm')
export const WASM_SHA256 = 'd21f7334083432b0b49ccd2c8071a270638ff013eb8c09926bebe1f4083d604f'

/** In Ghostty's source: the file, the line, and what it is here. */
const CHANGES = [
  // A resize that fails says so, in place of leaving the terminal half done.
  [
    'src/terminal/c/terminal.zig',
    'wrapper.terminal.resize(wrapper.alloc, @intCast(cols), @intCast(rows)) catch return;',
    'wrapper.terminal.resize(wrapper.alloc, @intCast(cols), @intCast(rows)) catch @panic("resize");',
  ],
  // A key keeps a copy of what it types: ghostty-web frees the text before it asks what to send
  // the shell, and built safe, what's freed is soon overwritten. Ctrl+C would type garbage.
  [
    'src/terminal/c/key_event.zig',
    'event.utf8 = if (utf8) |ptr| ptr[0..len] else "";',
    'event.utf8 = if (utf8) |ptr| event_.?.alloc.dupe(u8, ptr[0..len]) catch "" else "";',
  ],
  [
    'src/terminal/c/key_event.zig',
    '    alloc.destroy(wrapper);',
    '    if (wrapper.event.utf8.len > 0) alloc.free(wrapper.event.utf8);\n    alloc.destroy(wrapper);',
  ],
] as const

export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** Without its debug sections, 1.8 MB of it. The functions keep their names, for crash reports. */
function withoutDebugInfo(wasm: Uint8Array) {
  const kept = [wasm.subarray(0, 8)]
  let at = 8
  const number = () => {
    let value = 0
    for (let shift = 1; ; shift *= 128) {
      const byte = wasm[at++] ?? 0
      value += (byte & 127) * shift
      if (byte < 128) return value
    }
  }
  while (at < wasm.length) {
    const start = at
    const custom = wasm[at++] === 0
    const size = number()
    const end = at + size
    const length = custom ? number() : 0
    const name = new TextDecoder().decode(wasm.subarray(at, at + length))
    if (!name.startsWith('.debug_')) kept.push(wasm.subarray(start, end))
    at = end
  }
  return Buffer.concat(kept)
}

async function build() {
  const zigSha = ZIG_SHA256[process.arch]
  if (process.platform !== 'linux' || !zigSha) throw new Error('Run this on Linux (see the top).')
  const dir = mkdtempSync(join(tmpdir(), 'gui-ghostty-'))
  const web = join(dir, 'ghostty-web')
  const ghostty = join(web, 'ghostty')
  const run = (cwd: string, command: string, ...args: string[]) =>
    execFileSync(command, args, {
      cwd,
      env: { ...process.env, ZIG_GLOBAL_CACHE_DIR: join(dir, 'cache') },
      stdio: ['ignore', 'pipe', 'inherit'],
    })
  try {
    const name = `zig-${process.arch === 'x64' ? 'x86_64' : 'aarch64'}-linux-${ZIG}`
    const response = await fetch(`https://ziglang.org/download/${ZIG}/${name}.tar.xz`)
    const zig = new Uint8Array(await response.arrayBuffer())
    if (sha256(zig) !== zigSha) throw new Error('Not the Zig that is pinned here')
    writeFileSync(join(dir, 'zig.tar.xz'), zig)
    run(dir, 'tar', 'xf', 'zig.tar.xz')

    const repo = 'https://github.com/coder/ghostty-web.git'
    run(dir, 'git', 'clone', '-q', '--depth', '1', '-b', `v${GHOSTTY_WEB}`, repo, web)
    const commit = run(web, 'git', 'rev-parse', 'HEAD').toString().trim()
    if (commit !== COMMIT) throw new Error(`v${GHOSTTY_WEB} is ${commit} now`)
    // The Ghostty that commit names, and the patch it puts on it (its scripts/build-wasm.sh).
    run(web, 'git', 'submodule', 'update', '-q', '--init', '--depth', '1')
    run(ghostty, 'git', 'apply', '--whitespace=nowarn', '../patches/ghostty-wasm-api.patch')
    for (const [file, from, to] of CHANGES) {
      const source = readFileSync(join(ghostty, file), 'utf8')
      if (source.split(from).length !== 2) throw new Error(`${file} has no such line`)
      writeFileSync(
        join(ghostty, file),
        source.replace(from, () => to),
      )
    }
    const target = ['-Dtarget=wasm32-freestanding', '-Doptimize=ReleaseSafe']
    run(ghostty, join(dir, name, 'zig'), 'build', 'lib-vt', ...target)

    const wasm = withoutDebugInfo(readFileSync(join(ghostty, 'zig-out/bin/ghostty-vt.wasm')))
    writeFileSync(WASM, wasm)
    const got = sha256(wasm)
    console.log(got === WASM_SHA256 ? 'The same file as before.' : `WASM_SHA256 is now ${got}`)
    if (got !== WASM_SHA256) process.exitCode = 1
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) await build()
