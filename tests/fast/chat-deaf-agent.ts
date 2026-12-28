import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { finish } from '../fixtures/fake-acp-agent'
import {
  agentPid,
  alive,
  type Chat,
  cleanUp,
  end,
  planFile,
  replan,
  scene,
  steps,
  stopInVain,
  times,
  until,
} from './agent-chat'

// What a chat does with an agent that hangs, or is busy for long, with a message half in its pipe:
// everything Gui says after that waits behind it.

// In Electron a write to the agent is over once its pipe has taken it, or fails as the agent ends.
// Bun says so at once, whatever the pipe holds, so here it waits as Electron's does.
Object.assign(Writable, {
  toWeb: (stdin: Writable) => {
    const earlier = times('deaf')
    const full = () => times('deaf') > earlier && !existsSync(finish(planFile, 'hear'))
    let gone: Error | null = null
    // Its end is heard of here first when something is on its way to it.
    stdin.on('error', (error) => {
      gone ??= error
    })
    stdin.once('close', () => {
      gone ??= new Error('write EPIPE')
    })
    const write = async (bytes: Uint8Array) => {
      while (full() && !gone) await sleep(5)
      if (gone) throw gone
      stdin.write(bytes)
    }
    return new WritableStream<Uint8Array>({ write })
  },
})

/** As much as a picture, and far more than a pipe holds */
const BIG = 'x'.repeat(2 * 1024 * 1024)
const cancels = () => steps().filter((step) => step.startsWith('cancel:')).length
const statuses = ({ controller }: Chat) => controller.snapshot().turns.map((turn) => turn.status)
/** `task`, which never ended before. */
const ends = (what: string, task: Promise<unknown>) =>
  Promise.race([
    task,
    sleep(15_000, undefined, { ref: false }).then(() => assert.fail(`Never ended: ${what}`)),
  ])
/** Sends a message the agent leaves in its pipe. */
async function sendUnread({ controller, turn }: Chat) {
  assert.equal(controller.send(BIG), true)
  await until('it hangs', () => steps().includes('deaf'))
  await until('its message', () => controller.meta.status === 'working')
  await sleep(100)
  assert.equal(turn()?.status, 'running')
  assert.equal(times('prompt'), 0)
}

const unhandled: unknown[] = []
process.on('unhandledRejection', (error) => unhandled.push(error))

try {
  // Stop ends it, and the next message goes to a new one.
  await scene({ deaf: true }, async (chat) => {
    await sendUnread(chat)
    const hung = agentPid()
    await ends('Stop', stopInVain(chat))
    assert.deepEqual(statuses(chat), ['cancelled'])
    await until('it was stopped', () => !alive(hung))
    replan({})
    chat.controller.send('And this')
    await chat.over()
    assert.deepEqual(statuses(chat), ['cancelled', 'done'])
    assert.notEqual(agentPid(), hung)
  })

  // So does New chat.
  await scene({ deaf: true }, async (chat) => {
    await sendUnread(chat)
    const hung = agentPid()
    await ends('New chat', chat.controller.reset())
    assert.deepEqual(statuses(chat), [])
    await until('it was stopped', () => !alive(hung))
  })

  // An agent can be gone a moment before its pipe closes: what's written then fails, and no more.
  const gone = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  const closed = once(gone, 'close')
  await once(gone, 'spawn')
  const pipe = Writable.toWeb(gone.stdin).getWriter()
  pipe.closed.catch(() => undefined)
  gone.kill('SIGKILL')
  // Nothing here hears of its end meanwhile.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
  await pipe.write(new TextEncoder().encode(BIG)).catch(() => undefined)
  await closed
  await sleep(50)
  assert.deepEqual(unhandled, [])
  await assert.rejects(pipe.write(new Uint8Array(1)))

  // One that was only busy hears it, once, and goes on with the chat.
  await scene({ deaf: true }, async (chat) => {
    await sendUnread(chat)
    const slow = agentPid()
    await ends('the request to stop', chat.controller.cancel())
    await sleep(1200)
    assert.equal(cancels(), 0)
    end('hear')
    await chat.over()
    await until('it was told', () => cancels() > 0)
    replan({})
    chat.controller.send('And this')
    await until('the next message', () => times('prompt') === 2)
    await chat.over()
    assert.equal(cancels(), 1)
    assert.equal(agentPid(), slow)
  })

  // Claude is told again while it still works, but not while the last time is still on its way.
  await scene({ claude: { steers: true, before: ['deaf', 'wait:never'] } }, async (chat) => {
    const { controller } = chat
    controller.send('Start the build')
    await until('it hangs', () => steps().includes('deaf'))
    await until('it works', () => controller.meta.canSteer)
    controller.send(BIG, [], [], null, true)
    await sleep(100)
    await ends('the request to stop', controller.cancel())
    await sleep(2600)
    end('steer')
    end('hear')
    await chat.over()
    assert.deepEqual(statuses(chat), ['cancelled'])
    assert.ok(cancels() === 1 || cancels() === 2, `Told ${cancels()} times`)
  })

  await sleep(100)
  assert.deepEqual(unhandled, [])
  console.log('An agent that no longer reads passed.')
} finally {
  await cleanUp()
}
process.exit(0)
