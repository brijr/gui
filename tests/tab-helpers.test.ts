import { afterEach, describe, expect, test } from 'bun:test'
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isAllowedPreviewFrameUrl,
  needsNode,
  resolveBoardFrameFile,
  resolveEditableSource,
} from '../src/main/tab-helpers'
import type { ProjectInfo } from '../src/shared/types'
import { CAN_SYMLINK_FILES, linkDir } from './symlinks'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeWorkspace() {
  const base = await mkdtemp(join(tmpdir(), 'gui-tab-helpers-'))
  dirs.push(base)
  const root = join(base, 'project')
  const outside = join(base, 'outside')
  await mkdir(join(root, 'src'), { recursive: true })
  await mkdir(outside, { recursive: true })
  const appFile = join(root, 'src', 'App.tsx')
  const outsideFile = join(outside, 'secret.tsx')
  await writeFile(appFile, 'export const App = () => <h1>Hello</h1>\n')
  await writeFile(outsideFile, 'export const Secret = () => <h1>Top Secret</h1>\n')
  return { base, root, outside, appFile, outsideFile }
}

describe('resolveEditableSource', () => {
  test('allows regular source files inside the project root', async () => {
    const { root, appFile } = await makeWorkspace()
    const resolved = await resolveEditableSource(root, 'src/App.tsx', {
      home: '/nonexistent-home',
      protectedDirs: [],
    })
    expect(resolved).toBe(await realpath(appFile))
  })

  test('rejects sensitive configs, dotfiles, node_modules, traversal, and missing files', async () => {
    const { root } = await makeWorkspace()
    await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(root, 'vite.config.ts'), 'export default {}\n')
    await writeFile(join(root, 'package.json'), '{}\n')
    await writeFile(join(root, '.env'), 'SECRET=1\n')
    await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')

    const opts = { home: '/nonexistent-home', protectedDirs: [] }
    expect(await resolveEditableSource(root, 'vite.config.ts', opts)).toBeNull()
    expect(await resolveEditableSource(root, 'package.json', opts)).toBeNull()
    expect(await resolveEditableSource(root, '.env', opts)).toBeNull()
    expect(await resolveEditableSource(root, 'node_modules/pkg/index.js', opts)).toBeNull()
    expect(await resolveEditableSource(root, '../outside/secret.tsx', opts)).toBeNull()
    expect(await resolveEditableSource(root, 'src/DoesNotExist.tsx', opts)).toBeNull()
  })

  test('rejects hardlinks to external files', async () => {
    const { root, outsideFile } = await makeWorkspace()
    const hardlink = join(root, 'src', 'hardlinked.tsx')
    await link(outsideFile, hardlink)
    const opts = { home: '/nonexistent-home', protectedDirs: [] }
    expect(await resolveEditableSource(root, 'src/hardlinked.tsx', opts)).toBeNull()
  })

  test.skipIf(!CAN_SYMLINK_FILES)('rejects symlinked files and symlinked directories', async () => {
    const { root, outside, outsideFile } = await makeWorkspace()
    await symlink(outsideFile, join(root, 'src', 'escape.tsx'))
    await linkDir(outside, join(root, 'src', 'linked-dir'))
    const opts = { home: '/nonexistent-home', protectedDirs: [] }
    expect(await resolveEditableSource(root, 'src/escape.tsx', opts)).toBeNull()
    expect(await resolveEditableSource(root, 'src/linked-dir/secret.tsx', opts)).toBeNull()
  })
})

describe('resolveBoardFrameFile', () => {
  test('allows regular frame files inside frames/ and rejects symlinks, hardlinks, and escapes', async () => {
    const base = await mkdtemp(join(tmpdir(), 'gui-board-frame-'))
    dirs.push(base)
    const board = join(base, 'board')
    const outside = join(base, 'outside.html')
    await mkdir(join(board, 'frames'), { recursive: true })
    const homeFrame = join(board, 'frames', 'home.html')
    await writeFile(homeFrame, '<h1>Home</h1>')
    await writeFile(outside, '<h1>Outside</h1>')
    await writeFile(join(board, 'canvas.json'), '{}')

    expect(await resolveBoardFrameFile(board, homeFrame)).toBe(await realpath(homeFrame))
    expect(await resolveBoardFrameFile(board, join(board, 'canvas.json'))).toBeNull()
    expect(await resolveBoardFrameFile(board, outside)).toBeNull()

    const hardlinked = join(board, 'frames', 'hard.html')
    await link(outside, hardlinked)
    expect(await resolveBoardFrameFile(board, hardlinked)).toBeNull()

    if (CAN_SYMLINK_FILES) {
      const symlinked = join(board, 'frames', 'link.html')
      await symlink(outside, symlinked)
      expect(await resolveBoardFrameFile(board, symlinked)).toBeNull()
    }
  })
})

describe('isAllowedPreviewFrameUrl', () => {
  test('allows web and blank/srcdoc subframes, blocks OS protocol schemes', () => {
    expect(isAllowedPreviewFrameUrl('https://example.com/embed', null)).toBe(true)
    expect(isAllowedPreviewFrameUrl('http://127.0.0.1:3000/embed', null)).toBe(true)
    expect(isAllowedPreviewFrameUrl('about:blank', null)).toBe(true)
    expect(isAllowedPreviewFrameUrl('about:srcdoc', null)).toBe(true)

    expect(isAllowedPreviewFrameUrl('file:///etc/passwd', null)).toBe(false)
    expect(isAllowedPreviewFrameUrl('vscode://file/tmp/a', null)).toBe(false)
    expect(isAllowedPreviewFrameUrl('smb://fileserver/share', null)).toBe(false)
    expect(isAllowedPreviewFrameUrl('javascript:alert(1)', null)).toBe(false)
    expect(isAllowedPreviewFrameUrl('about:preferences', null)).toBe(false)
  })

  test('blocks loopback subframes in remote preview tabs unless matching a loopback remoteOrigin', () => {
    const remote = 'https://app.tail123.ts.net'
    expect(isAllowedPreviewFrameUrl('https://cdn.example.com/frame', remote)).toBe(true)
    expect(isAllowedPreviewFrameUrl('about:blank', remote)).toBe(true)
    expect(isAllowedPreviewFrameUrl('http://127.0.0.1:3000/', remote)).toBe(false)
    expect(isAllowedPreviewFrameUrl('http://localhost:8080/', remote)).toBe(false)
    expect(isAllowedPreviewFrameUrl('http://canvas.localhost:9000/', remote)).toBe(false)

    // Loopback gui_open_url tabs allow same-origin iframes, but block other loopback origins/ports.
    const loopbackRemote = 'http://localhost:3000'
    expect(isAllowedPreviewFrameUrl('http://localhost:3000/embed', loopbackRemote)).toBe(true)
    expect(isAllowedPreviewFrameUrl('http://localhost:8080/other', loopbackRemote)).toBe(false)
    expect(isAllowedPreviewFrameUrl('http://127.0.0.1:29417/mcp', loopbackRemote)).toBe(false)
    expect(isAllowedPreviewFrameUrl('http://127.0.0.1:3000/embed', loopbackRemote)).toBe(false)
  })
})

describe('needsNode', () => {
  const base: ProjectInfo = {
    root: '/p',
    name: 'p',
    packageManager: 'npm',
    devCommand: null,
    devScript: null,
    appDir: null,
    custom: null,
    productionScript: null,
    expo: null,
  }

  test('does not require Node.js for a plain static HTML project with no installs', () => {
    expect(needsNode({ ...base, staticSite: true }, [])).toBe(false)
  })

  test('still requires Node.js for an empty npm project', () => {
    expect(needsNode(base, [])).toBe(true)
  })
})
