// Isolated process: ⌘Z writes deleted pages back into a real folder, while another program, or
// another Gui, is at work in it and the disk refuses things. Names after the script run only those.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { watch } from 'node:fs'
import * as fs from 'node:fs/promises'
import { basename, join } from 'node:path'
import { CAN_SYMLINK_FILES } from '../symlinks'

const nativeFs = { ...fs }
/** The system's own; `canvas-on-disk` stands in for it. */
const watchFolder = watch
type Hook = (path: string) => unknown
const nothing: Hook = () => {}
/** Before a page gets its place; before its text is written, there or to a temp file; before it's read */
let placing = nothing
let writing = nothing
let reading = nothing
/** Before something is deleted */
let removing = nothing
/** A disk without hard links, as exFAT */
let noLinks = false
const coded = (code: string) => Object.assign(new Error(code), { code })
const isPage = (path: unknown) => String(path).endsWith('.html')
const isTemp = (path: unknown) => basename(String(path)).startsWith('.gui-')

mock.module('node:fs/promises', () => ({
  ...nativeFs,
  link: async (from: string, to: string) => {
    if (noLinks) throw coded('EPERM')
    if (isPage(to)) await placing(to)
    return nativeFs.link(from, to)
  },
  rm: async (...args: Parameters<typeof fs.rm>) => {
    await removing(String(args[0]))
    return nativeFs.rm(...args)
  },
  writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
    const path = String(args[0])
    if (isPage(path) || isTemp(path)) await writing(path)
    if (isPage(path)) await placing(path)
    return nativeFs.writeFile(...args)
  },
  readFile: async (...args: Parameters<typeof fs.readFile>) => {
    if (isPage(args[0])) await reading(String(args[0]))
    return nativeFs.readFile(...args)
  },
}))
const atomic = { ...(await import('../../src/main/atomic-file')) }
mock.module('../../src/main/atomic-file', () => ({
  ...atomic,
  // On a Mac, pages get their place by this.
  replaceFile: async (...args: Parameters<typeof atomic.replaceFile>) => {
    const [from, to] = args
    if (noLinks && isTemp(from)) throw coded('EPERM')
    if (isTemp(from)) await placing(to)
    return atomic.replaceFile(...args)
  },
}))
const { base, canvasAt, layout, until, wait } = await import('../canvas-on-disk')
const { BoardSession } = await import('../../src/main/board-session')
type Board = import('../canvas-on-disk').Board
type Canvas = ReturnType<typeof canvasAt>

/** Long enough for Gui to have looked at what others did */
const SETTLED_MS = 450
const THEIRS = 'What someone else wrote'
const all = layout(24)
const ids = all.map(({ id }) => id)
const [first, second] = ids
const last = ids[23]
const text = (path: string) => nativeFs.readFile(path, 'utf8').catch((error) => error.code)
const inFrames = (canvas: Canvas) => nativeFs.readdir(join(canvas.root, 'frames'))

/** A canvas of 24 pages that the user has just deleted */
async function deleted(name: string, run: (board: Board, canvas: Canvas) => Promise<void>) {
  const canvas = canvasAt(name)
  await canvas.pages(all)
  await canvas.save(all)
  await canvas.open(async (board) => {
    await board.remove(ids)
    await wait(SETTLED_MS)
    await run(board, canvas)
  })
}
/** All are back where they were, here and in `canvas.json`, each whole, but those `theirs`. */
async function allBack(board: Board, canvas: Canvas, theirs: string[] = []) {
  // Another Gui may have found some of them first: then they come in another order.
  for (const { frames } of [board, await canvas.saved()])
    assert.deepEqual(
      frames.toSorted((a, b) => (a.id < b.id ? -1 : 1)),
      all,
    )
  for (const { id, name } of all)
    assert.equal(await text(canvas.page(id)), theirs.includes(id) ? THEIRS : name)
  assert.deepEqual(
    (await inFrames(canvas)).sort(),
    ids.map((id) => `${id}.html`),
  )
}
/** For a page that comes, or can't come, at the last moment */
const at = (path: string, run: () => unknown) => (to: string) => (to === path ? run() : undefined)
const refuse = (code: string) => () => {
  throw coded(code)
}

const cases: Record<string, (name: string) => Promise<void>> = {
  async 'Gui ended halfway'(name) {
    await deleted(name, async (board, canvas) => {
      let end = nothing as () => void
      const ended = new Promise<void>((resolve) => {
        end = resolve
      })
      writing = async (path) => {
        await nativeFs.writeFile(path, 'Pa')
        await ended
        throw coded('ENDED')
      }
      const halfway = assert.rejects(board.undo(), /ENDED/)
      await until(async () => (await inFrames(canvas)).length > 0)
      const pages = (await inFrames(canvas)).filter(isPage)
      end()
      await halfway
      assert.deepEqual(pages, [], 'None is there cut off')
    })
  },

  async 'a disk that fills up'(name) {
    for (const without of [false, true]) {
      noLinks = without
      await deleted(`${name}-${without}`, async (board, canvas) => {
        let count = 0
        writing = () => (++count === 12 ? refuse('ENOSPC')() : undefined)
        await assert.rejects(board.undo(), /ENOSPC/)
        assert.deepEqual(await inFrames(canvas), [])
        // As git does with an empty folder
        await nativeFs.rmdir(join(canvas.root, 'frames'))
        await wait(SETTLED_MS)
        assert.equal(await board.undo(), true)
        await allBack(board, canvas)
      })
    }
  },

  async 'one that can’t come back'(name) {
    await deleted(name, async (board, canvas) => {
      placing = at(canvas.page(last), refuse('EBUSY'))
      await assert.rejects(board.undo(), /EBUSY/)
      assert.deepEqual(
        (await inFrames(canvas)).sort(),
        ids.slice(0, 23).map((id) => `${id}.html`),
      )
      placing = nothing
      assert.equal(await board.undo(), true)
      await allBack(board, canvas)
    })
  },

  async 'one that can’t come back, and one someone writes in as it has'(name) {
    await deleted(name, async (board, canvas) => {
      placing = async (to) => {
        at(canvas.page(last), refuse('EBUSY'))(to)
        await at(canvas.page(ids[20]), () => nativeFs.writeFile(canvas.page(first), THEIRS))(to)
      }
      await assert.rejects(board.undo(), /EBUSY/)
      assert.equal(await text(canvas.page(first)), THEIRS)
    })
  },

  async 'a page of someone else’s that comes at the last moment'(name) {
    for (const without of [false, true]) {
      noLinks = without
      await deleted(`${name}-${without}`, async (board, canvas) => {
        placing = at(canvas.page(second), () => nativeFs.writeFile(canvas.page(second), THEIRS))
        // On a disk without links it's only there as the page is written, and then it's an error.
        if (without) await assert.rejects(board.undo(), /EEXIST/)
        else assert.equal(await board.undo(), true)
        if (!without) await allBack(board, canvas, [second])
        assert.equal(await text(canvas.page(second)), THEIRS)
        // Deleting them again would lose what was written.
        assert.ok(!(await board.redo()))
        assert.equal(await text(canvas.page(second)), THEIRS)
      })
    }
  },

  async 'a page that can’t be read'(name) {
    await deleted(name, async (board, canvas) => {
      await nativeFs.writeFile(canvas.page(first), THEIRS)
      reading = at(canvas.page(first), refuse('EACCES'))
      await assert.rejects(board.undo(), /EACCES/)
      assert.deepEqual(await inFrames(canvas), [`${first}.html`])
      assert.equal(await text(canvas.page(first)), THEIRS)
      // It was held for a moment, and then it's gone.
      reading = nothing
      await nativeFs.rm(canvas.page(first))
      assert.equal(await board.undo(), true)
      await allBack(board, canvas)
      const made = await board.create({ name: 'New', width: 9, height: 9, html: '' })
      reading = at(canvas.page(made.id), refuse('EBUSY'))
      await assert.rejects(board.undo(), /EBUSY/)
      assert.equal(await text(canvas.page(made.id)), '', 'It may be someone else’s by now')
    })
  },

  async 'another Gui opens the canvas meanwhile'(name) {
    for (const when of ['writing', 'placing']) {
      await deleted(`${name}-${when}`, async (board, canvas) => {
        let count = 0
        const other = new BoardSession(canvas.root, `${name}-other`)
        const open = () => (++count === 12 ? other.open() : undefined)
        if (when === 'writing') writing = open
        else placing = open
        assert.equal(await board.undo(), true)
        for (const { id, name } of all) assert.equal(await text(canvas.page(id)), name)
        await other.dispose()
      })
    }
  },

  async 'temp files of a Gui that was ended'(name) {
    const canvas = canvasAt(name)
    await canvas.pages(all)
    await canvas.save(all)
    const left = join(canvas.root, 'frames', '.gui-0123456789ab.tmp')
    await nativeFs.writeFile(left, 'Pa')
    await nativeFs.utimes(left, 1, 1)
    await canvas.open(async () => assert.equal(await text(left), 'ENOENT'))
  },

  async 'temp files someone deletes'(name) {
    await deleted(name, async (board, canvas) => {
      placing = async () => {
        placing = nothing
        for (const temp of (await inFrames(canvas)).filter(isTemp))
          await nativeFs.rm(join(canvas.root, 'frames', temp), { force: true })
      }
      assert.equal(await board.undo(), true)
      await allBack(board, canvas)
    })
  },

  async 'the same page by a name in upper case'(name) {
    await deleted(name, async (board, canvas) => {
      const upper = join(canvas.root, 'frames', `${first.toUpperCase()}.html`)
      await nativeFs.writeFile(upper, 'Page 0')
      // Where case tells them apart, it's another file.
      if ((await text(canvas.page(first))) === 'ENOENT') await nativeFs.rm(upper)
      assert.equal(await board.undo(), true)
      await allBack(board, canvas)
    })
  },

  async 'the same page, which someone saves as it’s looked at'(name) {
    await deleted(name, async (board, canvas) => {
      placing = at(canvas.page(last), refuse('EBUSY'))
      await assert.rejects(board.undo(), /EBUSY/)
      // Those that are there stay as they are, whatever is written in them by then.
      const were = await nativeFs.stat(canvas.page(first))
      placing = nothing
      removing = at(canvas.page(first), () => nativeFs.writeFile(canvas.page(first), THEIRS))
      assert.equal(await board.undo(), true)
      await allBack(board, canvas)
      assert.equal((await nativeFs.stat(canvas.page(first))).ino, were.ino)
    })
  },

  async 'pages someone deletes later'(name) {
    await deleted(name, async (board, canvas) => {
      assert.equal(await board.undo(), true)
      const heard = new Set<string>()
      const watcher = watchFolder(canvas.root, { recursive: true }, (_, file) => {
        heard.add(basename(String(file)))
      })
      await wait(SETTLED_MS)
      heard.clear()
      await nativeFs.rm(canvas.page(first))
      await until(() => heard.has(`${first}.html`)).finally(() => watcher.close())
    })
  },

  async 'a link that comes at the last moment'(name) {
    if (!CAN_SYMLINK_FILES) return
    await deleted(name, async (board, canvas) => {
      const target = join(canvas.root, 'theirs')
      await nativeFs.writeFile(target, THEIRS)
      placing = at(canvas.page(first), () => {
        placing = nothing
        return nativeFs.symlink('../theirs', canvas.page(first))
      })
      assert.equal(await board.undo(), true)
      assert.ok((await nativeFs.lstat(canvas.page(first))).isFile())
      await allBack(board, canvas)
      assert.equal(await text(target), THEIRS)
    })
  },
}

const named = process.argv.slice(2)
const failed: string[] = []
try {
  for (const [name, run] of Object.entries(cases)) {
    if (named.length && !named.some((start) => name.startsWith(start))) continue
    await run(name.replace(/\W+/g, '-').toLowerCase()).catch((error: Error) => {
      failed.push(`${name}: ${error.stack ?? error}`)
    })
    writing = placing = reading = removing = nothing
    noLinks = false
  }
  if (failed.length) throw new Error(failed.join('\n\n'))
  console.log('Pages put back on a canvas passed.')
} finally {
  await nativeFs.rm(base, { recursive: true, force: true })
}
