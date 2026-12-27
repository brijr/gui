import { expect, test } from 'bun:test'
import { renderAndSave } from '../src/main/board-export'

// Exporting several frames: one is saved while the next renders, and never more than that.

/** Each step's start and end, in order; a step ends when it's let go. */
function steps() {
  const log: string[] = []
  const open = new Map<string, { end: () => void; fail: (error: Error) => void }>()
  const step = (name: string) => {
    log.push(name)
    return new Promise<void>((resolve, reject) => {
      open.set(name, { end: resolve, fail: reject })
    }).finally(() => log.push(`${name} done`))
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  return {
    log,
    end: async (name: string) => {
      open.get(name)?.end()
      await settle()
    },
    fail: async (name: string) => {
      open.get(name)?.fail(new Error(name))
      await settle()
    },
    render: async (frame: string) => {
      await step(`render ${frame}`)
      return () => step(`save ${frame}`)
    },
  }
}

test('a frame is saved as the next renders, and only one more waits', async () => {
  const { log, end, render } = steps()
  const all = renderAndSave(['a', 'b', 'c'], render)
  await end('render a')
  expect(log).toEqual(['render a', 'render a done', 'save a', 'render b'])
  await end('render b')
  // b is rendered: it waits for a's file, and c isn't rendered until b's is being made.
  expect(log.slice(4)).toEqual(['render b done'])
  await end('save a')
  expect(log.slice(5)).toEqual(['save a done', 'save b', 'render c'])
  await end('save b')
  await end('render c')
  let done = false
  void all.then(() => {
    done = true
  })
  await new Promise((resolve) => setImmediate(resolve))
  expect(done).toBe(false)
  await end('save c')
  await all
})

test('a frame that can’t be rendered: the one before it is saved first', async () => {
  const { log, end, fail, render } = steps()
  const all = renderAndSave(['a', 'b', 'c'], render)
  let error: unknown = null
  const told = all.catch((reason) => {
    error = reason
  })
  await end('render a')
  await fail('render b')
  expect(error).toBeNull()
  await end('save a')
  await told
  expect(String(error)).toContain('render b')
  expect(log).not.toContain('render c')
})

test('a file that can’t be saved stops the export', async () => {
  const { log, end, fail, render } = steps()
  const all = renderAndSave(['a', 'b', 'c'], render)
  const told = all.then(
    () => 'saved',
    (reason) => String(reason),
  )
  await end('render a')
  await fail('save a')
  await end('render b')
  expect(await told).toContain('save a')
  expect(log).not.toContain('save b')
  expect(log).not.toContain('render c')
})

test('nothing to export', async () => {
  await renderAndSave([], async () => async () => {})
})
