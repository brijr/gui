// Isolated process: real folders and real git, with a canvas open in Gui while its pages and its
// canvas.json come and go in any order and at any speed. Names after the script run only those.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { BoardFrameLayout, BoardSection } from '../../src/shared/board'
import { type Board, base, canvasAt, layout, section, until, wait } from '../canvas-on-disk'
import { remove } from './remove'

mock.module('../../src/main/shell-env', () => ({
  getShellEnv: async () => process.env,
  addToPath: async () => {},
}))
const { Checkpoints } = await import('../../src/main/checkpoints')
const { boardLayout } = await import('../../src/main/canvas-undo')

// On Windows every page that git writes slowly is three processes, of 40 ms each.
const SIZES = process.platform === 'win32' ? [30] : [30, 200]
/** Gui has looked at what changed, and saved what it makes of it. */
const SETTLED_MS = 700

interface Layout {
  frames: BoardFrameLayout[]
  sections: BoardSection[]
}

/** Half of `count` frames that every branch has, and as many of its own, all where only it has them. */
function branch(name: string, count: number, places: number): Layout {
  const half = count / 2
  const shared = layout(half, 'both').map((frame) => ({
    ...frame,
    name: `${frame.name} on ${name}`,
    x: frame.x + places,
  }))
  const own = layout(half, name).map((frame) => ({ ...frame, y: frame.y + 20_000 + places }))
  return {
    frames: [...shared, ...own],
    sections: [section(`${name}-few`, own.slice(0, 3)), section(`${name}-rest`, own.slice(6, 12))],
  }
}

/** A project of the user's at `name`, in git, with a canvas in its folder `design`. */
async function project(name: string) {
  const root = join(base, name)
  const canvas = canvasAt(name, join(root, 'design'))
  await fs.mkdir(canvas.root, { recursive: true })
  await fs.writeFile(join(root, 'readme'), 'A project')
  await fs.writeFile(join(root, '.gitattributes'), 'design/frames/*.html filter=slow\n')
  const who = ['-c', 'user.name=Gui', '-c', 'user.email=gui@localhost', '-c', 'gc.auto=0']
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const git = async (...args: string[]) =>
    (await promisify(execFile)('git', [...who, ...args], { cwd: root, env })).stdout
  const commit = async (message = 'Canvas') => {
    await git('add', '-A')
    await git('commit', '-qm', message)
  }
  await git('init', '-q', '-b', 'without')
  await git('config', 'core.autocrlf', 'false')
  await commit('Without the canvas')
  return {
    canvas,
    git,
    commit,
    root,
    /** The canvas is exactly this in the folder. */
    async write({ frames, sections }: Layout) {
      await fs.rm(join(canvas.root, 'frames'), { recursive: true, force: true })
      await canvas.pages(frames)
      await canvas.save(frames, sections)
    },
    /** Every page git writes takes this long, and a little. */
    slow: (ms: number) => git('config', 'filter.slow.smudge', `sleep ${ms / 1000}; cat`),
    /** The board shows `wanted`, and Gui left what git wrote alone. */
    async shows(board: Board, wanted: Layout) {
      await until(() => board.frames.length === wanted.frames.length)
      await wait(SETTLED_MS)
      assert.deepEqual(board.frames, wanted.frames)
      assert.deepEqual(board.sections, wanted.sections)
      assert.equal(await git('status', '--porcelain'), '', 'canvas.json stays as git wrote it')
    },
  }
}

const cases: Record<string, (count: number, name: string) => Promise<void>> = {
  /** Git writes canvas.json, and then the pages it lists for as long as they take. */
  async 'slow checkout'(count, name) {
    const { canvas, git, commit, write, slow, shows } = await project(name)
    const [one, two] = [branch('one', count, 0), branch('two', count, 700)]
    for (const [at, to] of Object.entries({ one, two })) {
      await git('switch', '-qc', at)
      await write(to)
      await commit()
    }
    await slow(count > 100 ? 5 : 30)
    await canvas.open(async (board) => {
      await git('switch', '-q', 'one')
      await shows(board, one)
      await git('switch', '-q', 'two')
      await shows(board, two)
    })
  },

  /** Away and back before Gui has looked: canvas.json is as it knows it, the pages aren't in yet. */
  async 'two quick switches'(count, name) {
    const { canvas, git, commit, write, slow, shows, root } = await project(name)
    const [one, two] = [branch('one', count, 0), branch('two', 30, 700)]
    // Only the pages it comes back to are slow.
    const slowly = 'design/frames/one-*.html filter=slow\ndesign/frames/both-*.html filter=slow\n'
    await fs.writeFile(join(root, '.gitattributes'), slowly)
    await git('switch', '-qc', 'two')
    await write({ ...two, frames: two.frames.slice(15) })
    await commit()
    await git('switch', '-qc', 'one')
    await write(one)
    await commit()
    await slow(count > 100 ? 5 : 30)
    await canvas.open(async (board) => {
      await git('switch', '-q', 'two')
      await git('switch', '-q', 'one')
      await shows(board, one)
    })
  },

  /** Every commit put on another base brings a canvas.json and pages of its own. */
  async rebase(count, name) {
    const { canvas, git, commit, write, slow, shows, root } = await project(name)
    let now = branch('one', count, 0)
    await write({ ...now, sections: [] })
    await commit()
    await git('branch', 'base')
    for (let i = 1; i <= 4; i++) {
      const more = layout(3, `step-${i}`).map((frame) => ({ ...frame, y: -1000 * i }))
      now = {
        frames: [...now.frames.map((frame) => ({ ...frame, x: frame.x + 10 })), ...more],
        sections: [section('moving', more)],
      }
      await write(now)
      await commit(`Step ${i}`)
    }
    await git('switch', '-q', 'base')
    await fs.writeFile(join(root, 'readme'), 'Changed meanwhile')
    await commit()
    await git('switch', '-q', 'without')
    await slow(40)
    await canvas.open(async (board) => {
      await git('rebase', '-q', 'base')
      await shows(board, now)
    })
  },

  async 'reset and back'(count, name) {
    const { canvas, git, commit, write, slow, shows } = await project(name)
    await write(branch('one', count, 0))
    await commit()
    const last = branch('two', count, 700)
    await write(last)
    await commit()
    await slow(count > 100 ? 5 : 30)
    await canvas.open(async (board) => {
      await git('reset', '-q', '--hard', 'HEAD~1')
      await git('reset', '-q', '--hard', 'ORIG_HEAD')
      await shows(board, last)
    })
  },

  /** Put back on a branch without the canvas, canvas.json would keep git from going back. */
  async 'a branch without the canvas and back'(count, name) {
    const { canvas, git, commit, write, slow, shows, root } = await project(name)
    const one = branch('one', count, 0)
    // What stays of its folder there
    await fs.writeFile(join(canvas.root, 'notes'), 'Notes')
    await commit()
    await git('switch', '-qc', 'one')
    await write(one)
    await commit()
    await slow(count > 100 ? 5 : 30)
    await canvas.open(async (board) => {
      await git('switch', '-q', 'without')
      await until(() => board.frames.length === 0)
      await wait(SETTLED_MS)
      await board.save()
      assert.equal(await git('status', '--porcelain'), '', 'Nothing is put in git’s way')
      await git('switch', '-q', 'one')
      await shows(board, one)
      // And there and back at once
      await git('switch', '-q', 'without')
      await git('switch', '-q', 'one')
      await shows(board, one)
      await git('switch', '-q', 'without')
      await until(() => board.frames.length === 0)
    })
    assert.equal(await git('status', '--porcelain'), '', 'Nor as it closes')
    assert.equal(await fs.readFile(join(root, 'readme'), 'utf8'), 'A project')
  },

  async 'stash -u and pop'(count, name) {
    const { canvas, git, commit, write, slow, shows } = await project(name)
    const committed = branch('one', count, 0)
    await write(committed)
    await commit()
    await canvas.open(async (board) => {
      const [moved, renamed, deleted] = committed.frames.map((frame) => frame.id)
      await board.arrange([{ id: moved, x: -5000, y: 7 }])
      await board.rename(renamed, 'Named here')
      await board.remove([deleted])
      const made = await board.create({ name: 'Made here', width: 500, height: 600 })
      await board.addSection([made.id, moved], 'Put together')
      await fs.writeFile(canvas.page('agents'), 'By the agent')
      await until(() => board.has('agents'))
      await wait(SETTLED_MS)
      // The agent's page isn't in canvas.json yet, so it gets a place when it's back: another one
      // if that is before the page made here.
      const saved = () => ({
        frames: board.frames.filter((frame) => frame.id !== 'agents'),
        sections: [...board.sections],
      })
      const now = saved()
      const text = await fs.readFile(canvas.file, 'utf8')
      // Few pages, but Gui has looked at each before the next is in
      await slow(350)
      await git('stash', 'push', '-qu')
      await shows(board, committed)
      await git('stash', 'pop', '-q')
      await until(() => board.has('agents') && saved().frames.length === now.frames.length)
      await wait(SETTLED_MS)
      assert.deepEqual(saved(), now)
      assert.equal(await fs.readFile(canvas.file, 'utf8'), text)
      // And at once
      await git('stash', 'push', '-qu')
      await git('stash', 'pop', '-q')
      await wait(SETTLED_MS)
      assert.ok(board.has('agents'))
      assert.deepEqual(saved(), now)
      assert.equal(await fs.readFile(canvas.file, 'utf8'), text)
    })
  },

  /** What's there of a checkout that was killed stays as it is until git goes on with it. */
  async 'a checkout killed halfway'(count, name) {
    const { canvas, git, commit, write, slow, shows, root } = await project(name)
    const [one, two] = [branch('one', count, 0), branch('two', count, 700)]
    for (const [at, to] of Object.entries({ two, one })) {
      await git('switch', '-qc', at)
      await write(to)
      await commit()
    }
    const theirs = await git('show', 'two:design/canvas.json')
    await slow(20)
    await canvas.open(async (board) => {
      const checkout = spawn('git', ['switch', '-q', 'two'], { cwd: root, stdio: 'ignore' })
      const gone = new Promise((done) => checkout.once('close', done))
      await until(async () => (await fs.readFile(canvas.file, 'utf8').catch(() => '')) === theirs)
      await wait(150)
      // There git is a small program that starts the real one, which would go on without it. A
      // page's own process may have ended by itself, which taskkill calls a failure.
      if (process.platform === 'win32')
        await promisify(execFile)('taskkill', ['/pid', String(checkout.pid), '/t', '/f']).catch(
          () => undefined,
        )
      else checkout.kill('SIGKILL')
      await gone
      await wait(SETTLED_MS)
      assert.equal(await fs.readFile(canvas.file, 'utf8'), theirs)
      assert.ok(board.frames.length < count, 'Some of its pages never came')
      const places = new Map(two.frames.map((frame) => [frame.id, frame]))
      for (const frame of board.frames)
        if (places.has(frame.id)) assert.deepEqual(frame, places.get(frame.id))
    })
    assert.equal(await fs.readFile(canvas.file, 'utf8'), theirs, 'Closing leaves it too')
    await canvas.open(async (board) => {
      // Windows removes nothing that is still open in a program just killed.
      const unlocked = () => fs.rm(join(root, '.git', 'index.lock'), { force: true })
      await until(() =>
        unlocked().then(
          () => true,
          () => false,
        ),
      )
      await git('checkout', '-qf', 'two')
      await shows(board, two)
    })
  },

  /** rsync, cp -p and unzip keep the dates files had, which say nothing of when they came. */
  async 'files with old dates'(count, name) {
    const canvas = canvasAt(name, join(base, name))
    const [one, two] = [branch('one', count, 0), branch('two', count, 700)]
    await canvas.pages(one.frames)
    await canvas.save(one.frames, one.sections)
    await canvas.open(async (board) => {
      const old = new Date(Date.now() - 86_400_000)
      await canvas.save(two.frames, two.sections)
      await fs.utimes(canvas.file, old, old)
      const theirs = await fs.readFile(canvas.file, 'utf8')
      for (const frame of two.frames) {
        await wait(count > 100 ? 5 : 40)
        await canvas.pages([frame])
        await fs.utimes(canvas.page(frame.id), old, old)
        await fs.utimes(join(canvas.root, 'frames'), old, old)
      }
      for (const { id } of one.frames.slice(count / 2)) await fs.rm(canvas.page(id))
      await until(() => board.frames.length === count)
      await wait(SETTLED_MS)
      assert.deepEqual({ frames: board.frames, sections: board.sections }, two)
      assert.equal(await fs.readFile(canvas.file, 'utf8'), theirs)
    })
  },

  /** What the user does while the agent writes page after page is in the file, and ⌘Z has it. */
  async 'an agent writing pages'(count, name) {
    const canvas = canvasAt(name)
    const all = layout(count)
    await canvas.pages(all)
    await canvas.save(all, [section('first', all.slice(0, 10))])
    let written = 0
    let writing = true
    const wanted = new Map(all.map((frame) => [frame.id, frame]))
    const together: string[][] = []
    await canvas.open(async (board) => {
      const agent = (async () => {
        const gaps = [80, 400, 130, 280, 200, 340]
        while (writing) {
          await wait(gaps[written % gaps.length])
          await fs.writeFile(canvas.page(`agents-${written++}`), 'By the agent')
        }
      })()
      const change = (id: string, to: Partial<BoardFrameLayout>) => {
        const frame = wanted.get(id)
        assert.ok(frame)
        wanted.set(id, { ...frame, ...to })
      }
      for (let i = 0; i < 6; i++) {
        const [moved, renamed, deleted, back] = all.slice(10 + i * 3).map((frame) => frame.id)
        await board.arrange([{ id: moved, x: 900 * i, y: -2000 }])
        change(moved, { x: 900 * i, y: -2000 })
        await wait(110)
        await board.rename(renamed, `Named ${i}`)
        change(renamed, { name: `Named ${i}` })
        await wait(170)
        const made = await board.addSection([moved, renamed], `Together ${i}`)
        assert.ok(made)
        together.push([moved, renamed])
        await wait(60)
        // Taken back, a deletion is undone however many pages have come since.
        const place = board.frame(back)
        await board.remove([back])
        await wait([90, 300, 420, 510, 200, 650][i])
        assert.equal(await board.undo(), true)
        assert.deepEqual(board.frame(back), place)
        assert.equal(await fs.readFile(canvas.page(back), 'utf8'), all[10 + i * 3 + 3].name)
        await board.remove([deleted])
        wanted.delete(deleted)
      }
      writing = false
      await agent
    })
    const { frames, sections } = await canvas.saved()
    const saved = new Map(frames.map((frame) => [frame.id, frame]))
    for (const [id, frame] of wanted) assert.deepEqual(saved.get(id), frame)
    assert.deepEqual(
      sections.slice(1).map((made) => made.frames),
      together,
    )
    const theirs = frames.filter(({ id }) => !all.some((frame) => frame.id === id))
    assert.ok(theirs.every(({ id }) => id.startsWith('agents-')))
    assert.ok(theirs.length >= written - 2, 'All but those of the last quarter second')
  },

  /** Nothing is saved over a canvas.json that can't be read, and nothing is lost for it. */
  async 'canvas.json unreadable for a moment'(count, name) {
    const canvas = canvasAt(name, join(base, name))
    const [one, two] = [branch('one', count, 0), branch('two', count, 700)]
    await canvas.pages(one.frames)
    await canvas.save(one.frames, one.sections)
    await canvas.open(async (board) => {
      const [moved, renamed, never] = two.frames.map((frame) => frame.id)
      for (const { id } of [...one.frames.slice(count / 2), { id: never }])
        await fs.rm(canvas.page(id))
      await canvas.pages(two.frames.filter((frame) => frame.id !== never))
      await canvas.save(two.frames, two.sections)
      await until(() => board.has(two.frames[count - 1].id))
      const { error } = console
      console.error = () => undefined
      // When Gui, waiting for a page that never comes, looked again
      await wait(4000)
      await fs.chmod(canvas.file, 0o000)
      await wait(300)
      await board.arrange([{ id: moved, x: 1, y: 2 }])
      await wait(1700)
      await fs.chmod(canvas.file, 0o644)
      console.error = error
      await board.rename(renamed, 'Named meanwhile')
      await board.create({ name: 'Made meanwhile', width: 400, height: 300 })
    })
    const { frames } = await canvas.saved()
    assert.deepEqual(frames[0], { ...two.frames[0], x: 1, y: 2 })
    assert.equal(frames[1].name, 'Named meanwhile')
    assert.deepEqual(frames.slice(2, count), two.frames.slice(2))
    assert.equal(frames[count].id, 'made-meanwhile')
  },

  /** Changed by someone else and by the user before Gui had looked, the canvas is both. */
  async 'both at once'(count, name) {
    const canvas = canvasAt(name)
    const all = layout(count)
    await canvas.pages(all)
    await canvas.save(all)
    await canvas.open(async (board) => {
      for (const [i, pause] of [0, 40, 120, 220].entries()) {
        const { frames } = await canvas.saved()
        const theirs = frames.map((frame, at) => (at === i ? { ...frame, name: 'Theirs' } : frame))
        await canvas.save(theirs, [section('theirs', theirs.slice(5, 8))])
        await wait(pause)
        const [moved, deleted] = all.slice(10 + i * 2).map((frame) => frame.id)
        await board.arrange([{ id: moved, x: 5, y: 9000 + i }])
        await board.remove([deleted])
        await wait(SETTLED_MS)
        for (const { frames, sections } of [board, await canvas.saved()]) {
          const at = (id: string) => frames.find((frame) => frame.id === id)
          assert.equal(at(all[i].id)?.name, 'Theirs')
          assert.deepEqual(at(moved), { ...all[10 + i * 2], x: 5, y: 9000 + i })
          assert.equal(at(deleted), undefined)
          assert.equal(sections[0]?.id, 'theirs')
        }
      }
    })
  },

  /** An undone `rm` puts the frame back where it was, however soon after the turn ended. */
  async 'rm and undo of the turn'(count, name) {
    const all = layout(count)
    const [first, late] = [section('first', all.slice(2, 8)), section('late', all.slice(-5))]
    const turn = async (
      id: string,
      wanted: number,
      agent: (canvas: ReturnType<typeof canvasAt>, board: Board) => Promise<unknown>,
    ) => {
      const canvas = canvasAt(`${name}-${id}`)
      await canvas.pages(all)
      await canvas.save(all, [first, late])
      const checkpoints = new Checkpoints(canvas.root, join(base, 'checkpoints'))
      await checkpoints.init()
      await canvas.open(async (board) => {
        const edits = boardLayout(board, checkpoints, () => true)
        // As chat.ts does it
        await edits.save()
        const before = await checkpoints.snapshot('before')
        await agent(canvas, board)
        await edits.save()
        const after = await checkpoints.snapshot('after')
        await until(() => board.frames.length === wanted)
        const changes = await checkpoints.diff(before, after)
        const paths = changes.map((change) => change.path).filter((path) => path !== edits.path)
        await checkpoints.restore(before, paths, { since: after })
        await edits.restore([{ before, after }], after)
        const back = (at: { frames: readonly BoardFrameLayout[] }) =>
          assert.deepEqual(
            new Map(at.frames.map((f) => [f.id, f])),
            new Map(all.map((f) => [f.id, f])),
          )
        await until(() => board.frames.length === count)
        await wait(SETTLED_MS)
        back(board)
        back(await canvas.saved())
        assert.deepEqual(board.sections, [first, late])
      })
    }
    const [inFirst, inLate] = [all[4], all[count - 2]]
    const remove = (pause: number) => async (canvas: ReturnType<typeof canvasAt>) => {
      await fs.rm(canvas.page(inFirst.id))
      await fs.rm(canvas.page(inLate.id))
      await wait(pause)
    }
    await turn('100', count - 2, remove(100))
    await turn('500', count - 2, remove(500))
    await turn('2000', count - 2, remove(2000))
    // One that rewrote canvas.json by hand as well
    await turn('by-hand', count - 2, async (canvas) => {
      await remove(0)(canvas)
      const left = all.filter((frame) => frame !== inFirst && frame !== inLate)
      const few = { ...first, frames: first.frames.filter((id) => id !== inFirst.id).slice(0, 4) }
      await canvas.save(left, [few])
      await wait(400)
    })
    // One that moved frames with its tools, one right after the other
    await turn('moved', count, async (_, board) => {
      await board.arrange([{ id: inFirst.id, x: 9, y: 9 }], false, false)
      await wait(60)
      await board.arrange([{ id: inLate.id, x: 9, y: 9 }], false, false)
    })
  },

  /** A canvas in Gui's data stays one, whatever is deleted in it. */
  async 'everything deleted'(count, name) {
    const canvas = canvasAt(name)
    const all = layout(count)
    await canvas.pages(all)
    await canvas.save(all, [], { name: 'Mine' })
    for (const pause of [0, 600]) {
      await canvas.open(async (board) => {
        await fs.rm(canvas.file)
        await fs.rm(join(canvas.root, 'frames'), { recursive: true })
        await wait(pause)
        if (pause) assert.equal(board.frames.length, 0)
      })
      assert.equal((await canvas.saved()).name, 'Mine')
      await canvas.pages(all)
      await canvas.open((board) => assert.deepEqual(board.frames, all))
    }
  },
}

const named = process.argv.slice(2)
const runs = Object.entries(cases)
  .flatMap(([name, run]) => SIZES.map((count) => ({ name: `${name}, ${count}`, count, run })))
  .filter(({ name }) => !named.length || named.some((start) => name.startsWith(start)))
const failed: string[] = []
try {
  const next = async () => {
    for (let one = runs.pop(); one; one = runs.pop()) {
      const { name, count, run } = one
      const began = Date.now()
      await run(count, name.replace(/\W+/g, '-').toLowerCase()).catch((error: Error) => {
        failed.push(`${name} frames: ${error.stack ?? error}`)
      })
      if (named.length) console.log(`${name}: ${Date.now() - began} ms`)
    }
  }
  await Promise.all(Array.from({ length: 6 }, next))
  if (failed.length) throw new Error(failed.join('\n\n'))
  console.log('Canvases whose pages come and go passed.')
} finally {
  await remove(base)
}
