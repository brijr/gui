import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from '../src/main/device/simulators'
import { findExecutable } from '../src/main/executables'
import { SiteWatch } from '../src/main/site-watch'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const dirs: string[] = []

async function scratch() {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'gui-site-watch-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('when a change is reported', () => {
  /** Nothing is there to watch: only the changes the test tells of. */
  const told = (quiet: number, max: number) => {
    const at: number[] = []
    const started = performance.now()
    const site = new SiteWatch(
      join(tmpdir(), 'gui-no-such-folder'),
      () => at.push(performance.now() - started),
      40,
      quiet,
      max,
    )
    return { at, site }
  }

  test('changes without a name count once, after the flood, and never get lost', async () => {
    const { at, site } = told(400, 60_000)
    for (let i = 0; i < 5; i++) {
      site.changed(null)
      await wait(100)
    }
    expect(at).toHaveLength(0)
    await wait(700)
    expect(at).toHaveLength(1)
    site.close()
  })

  test('a flood that goes on and on still refreshes now and then', async () => {
    const { at, site } = told(400, 600)
    for (let i = 0; i < 20; i++) {
      site.changed(null)
      await wait(50)
    }
    expect(at.length).toBeGreaterThanOrEqual(1)
    expect(at.length).toBeLessThanOrEqual(2)
    site.close()
  })

  test('a save is as quick as ever, also in the middle of a flood', async () => {
    const { at, site } = told(5000, 60_000)
    site.changed('index.html')
    await wait(200)
    expect(at).toHaveLength(1)
    site.changed(null)
    site.changed('css/site.css')
    await wait(200)
    expect(at).toHaveLength(2)
    // That refresh showed whatever the change without a name was.
    site.changed(join('node_modules', 'left-pad', 'index.js'))
    await wait(200)
    expect(at).toHaveLength(2)
    site.changed(null)
    site.close()
    await wait(100)
    expect(at).toHaveLength(2)
  })
})

// In Node, which Gui is: Bun watches folders its own way.
const node = await findExecutable('node', process.env.PATH)

describe.skipIf(!node)('watching a plain HTML project, in Node', () => {
  let bundle = ''

  beforeAll(async () => {
    const entry = join(import.meta.dirname, '../src/main/static-server.ts')
    // This run's Bun, as a bundler.
    bundle = await run(process.execPath, ['build', entry, '--target=node', '--format=cjs'])
  })

  /** Runs `script` beside a StaticServer on a new project; it says what it saw with `tell`. */
  async function inNode(script: string) {
    const dir = await scratch()
    const root = join(dir, 'site')
    await mkdir(join(root, 'css', 'deep'), { recursive: true })
    await writeFile(join(root, 'index.html'), '<h1>v1</h1>')
    await writeFile(join(dir, 'server.cjs'), bundle)
    await writeFile(
      join(dir, 'run.cjs'),
      `const fs = require('node:fs')
      const { join } = require('node:path')
      const { spawn } = require('node:child_process')
      const root = ${JSON.stringify(root)}
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
      const uncaught = []
      process.on('uncaughtException', (error) => uncaught.push(error.code ?? error.message))
      let changes = 0
      const install = (n) => {
        for (let i = 0; i < n; i++) {
          const dir = join(root, 'node_modules', 'p' + Math.floor(i / 20))
          if (i % 20 === 0) fs.mkdirSync(dir, { recursive: true })
          fs.writeFileSync(join(dir, i + '.js'), 'x'.repeat(1500))
        }
      }
      // Another program's work, so this one's own pauses are the watching's.
      const elsewhere = (code) => new Promise((resolve) =>
        spawn(process.execPath, ['-e', code], { stdio: 'inherit' }).on('exit', resolve))
      const elsewhereInstall = (n) => elsewhere(
        "const fs=require('node:fs'),{join}=require('node:path'),root=" + JSON.stringify(root) + ";(" + install + ")(" + n + ")")
      /** Whether \`write\` is noticed. */
      const seen = async (write) => {
        await wait(600)
        const before = changes
        write()
        for (let i = 0; i < 40 && changes === before; i++) await wait(100)
        return changes > before
      }
      const put = (path) => () => {
        fs.mkdirSync(join(root, path, '..'), { recursive: true })
        fs.writeFileSync(join(root, path), String(Math.random()))
      }
      const start = async () => {
        const { StaticServer } = require('./server.cjs')
        const server = await StaticServer.start(root, { onChange: () => changes++ })
        await wait(600)
        changes = 0
        return server
      }
      ;(async () => {
        const told = await (async () => { ${script} })()
        process.stdout.write(JSON.stringify({ ...told, uncaught }))
        process.exit(0)
      })()`,
    )
    return JSON.parse(await run(node ?? 'node', [join(dir, 'run.cjs')], { timeout: 50_000 }))
  }

  test('an edit in any visible folder is seen, whenever that folder came', async () => {
    const got = await inNode(`
      install(40)
      await start()
      const got = {}
      got.top = await seen(put('index.html'))
      got.deep = await seen(put('css/deep/a.css'))
      got.madeLater = await seen(() => fs.mkdirSync(join(root, 'later/on'), { recursive: true }))
      got.inMadeLater = await seen(put('later/on/a.html'))
      fs.rmSync(join(root, 'css'), { recursive: true })
      put('css/deep/a.css')()
      got.inRemade = await seen(put('css/deep/a.css'))
      fs.renameSync(join(root, 'later'), join(root, 'moved'))
      got.inMoved = await seen(put('moved/on/a.html'))
      fs.rmSync(join(root, 'node_modules'), { recursive: true })
      got.afterRemoval = await seen(put('css/deep/a.css'))
      const before = changes
      await wait(400)
      install(40)
      put('.git/HEAD')()
      await wait(600)
      got.ignored = changes === before
      got.afterReinstall = await seen(put('moved/on/a.html'))
      return got`)
    expect(got).toEqual({
      top: true,
      deep: true,
      madeLater: true,
      inMadeLater: true,
      inRemade: true,
      inMoved: true,
      afterRemoval: true,
      ignored: true,
      afterReinstall: true,
      uncaught: [],
    })
  }, 60_000)

  describe.skipIf(process.platform !== 'linux')('on Linux', () => {
    test('deleting installed packages does not freeze the app', async () => {
      const got = await inNode(`
        install(10_000)
        const { monitorEventLoopDelay } = require('node:perf_hooks')
        await start()
        const watches = fs.readdirSync('/proc/self/fdinfo').reduce((sum, fd) => {
          try {
            return sum + (fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8').match(/^inotify/gm)?.length ?? 0)
          } catch { return sum }
        }, 0)
        const delay = monitorEventLoopDelay({ resolution: 5 })
        delay.enable()
        await elsewhere("require('node:fs').rmSync(" + JSON.stringify(join(root, 'node_modules')) + ", { recursive: true })")
        await wait(500)
        return { watches, longest: delay.max / 1e6, changes }`)
      // The project, css and css/deep: none of the 500 packages.
      expect(got.watches).toBe(3)
      // 1.6 s and more when every installed file is watched.
      expect(got.longest).toBeLessThan(500)
      expect(got.changes).toBe(0)
    }, 60_000)

    test('when the system allows no more watches, the folders it does watch still refresh', async () => {
      const got = await inNode(`
        const real = fs.watch
        let left = 4
        fs.watch = (path, ...rest) => {
          // Watching a tree isn't a watch of its own: Node asks again for each folder in it.
          if (!rest[0]?.recursive && left-- <= 0)
            throw Object.assign(new Error('ENOSPC: no space left on device, watch'), { code: 'ENOSPC' })
          return real(path, ...rest)
        }
        await start()
        install(200)
        for (const name of ['a', 'b', 'c']) put(name + '/page.html')()
        await wait(600)
        return { top: await seen(put('index.html')), deep: await seen(put('css/deep/a.css')) }`)
      expect(got).toEqual({ top: true, deep: true, uncaught: [] })
    }, 60_000)
  })

  test.skipIf(process.platform !== 'win32')(
    'on Windows an install refreshes the page once, when it is over',
    async () => {
      const got = await inNode(`
        const real = fs.watch
        let lost = 0
        fs.watch = (path, options, heard) => real(path, options, (event, name) => {
          if (name === null) lost++
          heard(event, name)
        })
        await start()
        await elsewhereInstall(3000)
        const during = changes
        await wait(3500)
        const after = changes
        return { lost, during, after, edit: await seen(put('index.html')) }`)
      // Without lost changes this says nothing: the flood has to be big enough.
      expect(got.lost).toBeGreaterThan(0)
      expect(got.during).toBe(0)
      expect(got.after).toBe(1)
      expect(got.edit).toBe(true)
      expect(got.uncaught).toEqual([])
    },
    60_000,
  )
})
