import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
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

describe('a file whose contents are the ones the page has', () => {
  /** Watches nothing by itself, since the folder comes later: only what the test tells of. */
  async function told() {
    const root = join(await scratch(), 'site')
    let reloads = 0
    const site = new SiteWatch(root, () => reloads++, 20, 20, 20)
    await mkdir(join(root, 'css'), { recursive: true })
    const file = (name: string) => join(root, name)
    /** How often the page loads again when the system tells of `names`. */
    const heard = async (...names: (string | null)[]) => {
      const before = reloads
      for (const name of names) site.changed(name)
      await wait(150)
      return reloads - before
    }
    return { site, file, heard }
  }
  const css = join('css', 'a.css')

  test('a mark after a save is no change, the next save is one', async () => {
    const { site, file, heard } = await told()
    await writeFile(file(css), 'red ')
    expect(await heard(css)).toBe(1)
    expect(await heard(css)).toBe(0)
    expect(await heard(css, css)).toBe(0)
    await writeFile(file(css), 'blue')
    expect(await heard(css)).toBe(1)
    // One file marked while another is saved.
    await writeFile(file('b.js'), '1')
    expect(await heard(css, 'b.js')).toBe(1)
    expect(await heard('b.js', css)).toBe(0)
    // Saved by putting a new file in its place, as many editors do.
    await writeFile(file('.new'), 'pink')
    await rename(file('.new'), file(css))
    expect(await heard(css)).toBe(1)
    expect(await heard(css)).toBe(0)
    // Other contents with the same time.
    const time = 1_700_000_000.5
    await utimes(file(css), time, time)
    expect(await heard(css)).toBe(1)
    await writeFile(file(css), 'yellow')
    await utimes(file(css), time, time)
    expect(await heard(css)).toBe(1)
    expect(await heard(css)).toBe(0)
    site.close()
  })

  test('what can’t be compared counts as a change every time', async () => {
    const { site, file, heard } = await told()
    // A disk of whole seconds: two saves may look the same.
    await writeFile(file('a.js'), '1')
    await utimes(file('a.js'), 1_700_000_000, 1_700_000_000)
    expect(await heard('a.js')).toBe(1)
    expect(await heard('a.js')).toBe(1)
    expect(await heard('css')).toBe(1)
    expect(await heard('css')).toBe(1)
    expect(await heard('gone.js')).toBe(1)
    expect(await heard('gone.js')).toBe(1)
    await writeFile(file(css), 'red')
    expect(await heard(css)).toBe(1)
    expect(await heard(css, null)).toBe(1)
    site.close()
  })

  // Windows says so of a folder in which a file was replaced, and only with the mark on that file.
  test('a folder whose list changed is no change by itself', async () => {
    const { site, file, heard } = await told()
    await writeFile(file(css), 'red')
    expect(await heard(css)).toBe(1)
    site.changed('css', true)
    expect(await heard(css)).toBe(0)
    site.changed('css', true)
    expect(await heard()).toBe(0)
    // The folder itself is another one, whatever else is said of it.
    site.changed('css')
    site.changed('css', true)
    expect(await heard()).toBe(1)
    site.changed('css', true)
    site.changed('css')
    expect(await heard()).toBe(1)
    // A file, or nothing any more.
    await writeFile(file(css), 'blue')
    site.changed(css, true)
    expect(await heard()).toBe(1)
    site.changed('gone', true)
    expect(await heard()).toBe(1)
    site.close()
  })

  test('a file deleted and put back is a change', async () => {
    const { site, file, heard } = await told()
    await writeFile(file('a.js'), '1')
    expect(await heard('a.js')).toBe(1)
    await rename(file('a.js'), file('.a.js'))
    expect(await heard('a.js')).toBe(1)
    await rename(file('.a.js'), file('a.js'))
    expect(await heard('a.js')).toBe(1)
    site.close()
  })

  test('what the page was given is known without a change, but only the first of it', async () => {
    const { site, file, heard } = await told()
    await writeFile(file('a.js'), '1')
    site.serves('a.js', await stat(file('a.js')))
    expect(await heard('a.js')).toBe(0)
    // Somebody else is given the new one before the system tells of it: the page still has the old.
    await writeFile(file('a.js'), '2')
    site.serves('a.js', await stat(file('a.js')))
    expect(await heard('a.js')).toBe(1)
    expect(await heard('a.js')).toBe(0)
    // It couldn't be read when the page asked. A mark may be all that says it can be now.
    site.failed('a.js')
    site.serves('a.js', await stat(file('a.js')))
    expect(await heard('a.js')).toBe(1)
    expect(await heard('a.js')).toBe(0)
    site.close()
  })

  test('after a flood nothing is taken for known', async () => {
    const { site, file, heard } = await told()
    const save = async (text: string, time: number) => {
      await writeFile(file('a.js'), text)
      await utimes(file('a.js'), time, time)
    }
    await save('1', 1_700_000_000.5)
    expect(await heard('a.js')).toBe(1)
    expect(await heard('a.js')).toBe(0)
    const flood = Array.from({ length: 5000 }, (_, i) => `${i}.html`)
    await save('22', 1_700_000_001.5)
    expect(await heard(...flood, 'a.js')).toBe(1)
    // Back to what it was before the flood.
    await save('1', 1_700_000_000.5)
    expect(await heard('a.js')).toBe(1)
    site.close()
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

  test('a mark on a file the page has is no change, and no disk is waited for', async () => {
    const got = await inNode(`
      const windows = process.platform === 'win32'
      const marked = {}
      const mark = (path) => () => {
        const on = (marked[path] = !marked[path])
        // One that saving the file doesn't set as well.
        if (windows) require('node:child_process').execFileSync('attrib', [on ? '+i' : '-i', join(root, path)])
        else fs.chmodSync(join(root, path), on ? 0o600 : 0o644)
      }
      put('css/deep/a.css')()
      const server = await start()
      const get = (path) => fetch(server.url + path).then((r) => r.text()).catch(() => 'failed')
      await get('')
      await get('css/deep/a.css')
      const got = {}
      got.served = await seen(mark('css/deep/a.css'))
      got.saved = await seen(put('css/deep/a.css'))
      got.marked = await seen(mark('css/deep/a.css'))
      got.page = await seen(mark('index.html'))
      got.replaced = await seen(() => {
        fs.writeFileSync(join(root, 'css/deep/.new'), 'as many editors save')
        fs.renameSync(join(root, 'css/deep/.new'), join(root, 'css/deep/a.css'))
      })
      got.markedAfter = await seen(mark('css/deep/a.css'))
      got.savedAgain = await seen(put('css/deep/a.css'))
      if (!windows && process.getuid() !== 0) {
        fs.chmodSync(join(root, 'css/deep/a.css'), 0)
        await wait(600)
        got.closed = await get('css/deep/a.css')
        got.opened = await seen(mark('css/deep/a.css'))
      } else Object.assign(got, { closed: 'failed', opened: true })
      const disk = require('node:fs/promises')
      const real = disk.lstat
      disk.lstat = () => new Promise(() => {})
      got.hungDisk = await seen(mark('index.html'))
      let looks = 0
      disk.lstat = (path) => { looks++; return real(path) }
      got.flood = await seen(() => { for (let i = 0; i < 1000; i++) put('flood/' + i + '.html')() })
      await wait(1000)
      got.fewLooks = looks <= 200
      return got`)
    expect(got).toEqual({
      served: false,
      saved: true,
      marked: false,
      page: false,
      replaced: true,
      markedAfter: false,
      savedAgain: true,
      closed: 'failed',
      opened: true,
      hungDisk: true,
      flood: true,
      fewLooks: true,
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
