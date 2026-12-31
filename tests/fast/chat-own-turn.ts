import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { TurnItem } from '../../src/shared/types'
import { type Step, wake } from '../fixtures/fake-acp-agent'
import {
  agentPid,
  alive,
  type Chat,
  cleanUp,
  counted,
  end,
  history,
  look,
  noVersions,
  open,
  planFile,
  replan,
  scene,
  steps,
  stopInVain,
  taken,
  times,
  until,
  untrust,
  userData,
} from './agent-chat'

const { Checkpoints } = await import('../../src/main/checkpoints')
const { keepAwake } = await import('../../src/main/keep-awake')
const { lastMessageFor } = await import('../../src/main/history-summary')
let awake = false
keepAwake.setWorking = (_chat, working) => {
  awake = working
}

/** Sends a message the agent answers at once, and leaves a command running. */
async function first({ controller, over }: Chat) {
  assert.equal(controller.send('Start the build'), true)
  await over()
  const { turns } = controller.snapshot()
  assert.equal(turns.length, 1)
  const why = turns[0].items.flatMap((item) => (item.kind === 'notice' ? [item.detail] : []))
  assert.equal(why.length, 0, `The first message has no version: ${why}`)
}
/** The agent goes on by itself: the turn that shows it, as soon as it's there. */
async function goesOn({ controller }: Chat, does: Step[]) {
  const { length } = controller.snapshot().turns
  wake(planFile, ['running', ...does, 'idle'])
  await until('its own turn', () => controller.snapshot().turns.length > length)
}
/** The same, once the version that turn begins with is taken. */
async function goesOnFromVersion(chat: Chat, does: Step[]) {
  const before = times('before')
  await goesOn(chat, does)
  await until('its first version', () => times('before') > before)
}
const said = (items: TurnItem[] = []) =>
  items.flatMap((item) => (item.kind === 'text' ? [item.text] : [])).join('')
const notices = (items: TurnItem[] = []) =>
  items.flatMap((item) => (item.kind === 'notice' ? [item.text] : []))
const statuses = ({ controller }: Chat) =>
  controller.snapshot().turns.map((turn) => `${turn.prompt || '-'}: ${turn.status}`)
const NO_VERSION = 'Couldn’t save a version, so this message can’t be undone.'
/** Versions, where the test holds up the one whose name starts with `held`. */
function slowVersions(held: string) {
  let go = () => {}
  const wait = new Promise<void>((resolve) => {
    go = resolve
  })
  const { snapshot, ...rest } = noVersions()
  return {
    versions: {
      ...rest,
      snapshot: async (message: string) => {
        const sha = await snapshot(message)
        if (message.startsWith(held)) await wait
        return sha
      },
    },
    go,
  }
}

try {
  // A command it left running ended: it goes on in a reply of its own, asks, and what's sent
  // meanwhile waits. Usage data counts the two messages, not this.
  await scene({ claude: {} }, async (chat) => {
    const { controller, turn, meta, over } = chat
    await first(chat)
    assert.equal(awake, false)
    let attention = 0
    const ended: string[] = []
    controller.on('attention', () => attention++)
    controller.on('turnEnd', ({ prompt }) => ended.push(prompt))
    await goesOnFromVersion(chat, ['wait:go', 'say:The build ', 'say:is done.', 'ask', 'step'])
    const own = turn()?.id ?? ''
    assert.equal(turn()?.prompt, '')
    assert.equal(controller.turnRunning, true)
    assert.equal(meta().status, 'working')
    assert.equal(awake, true)
    end('go')
    const question = () => turn()?.items.find((item) => item.kind === 'permission')
    await until('it asked', () => question() !== undefined)
    assert.equal(attention, 1)
    assert.equal(awake, false)
    assert.equal(controller.send('And this'), true)
    assert.equal(meta().queue.length, 1)
    controller.respondPermission(own, question()?.id ?? '', 'yes')
    await until('the message went out', () => controller.snapshot().turns.length === 3)
    await over()
    assert.deepEqual(statuses(chat), ['Start the build: done', '-: done', 'And this: done'])
    assert.equal(said(controller.snapshot().turns[1].items), 'The build is done.')
    assert.deepEqual(ended, ['', 'And this'])
    assert.equal(meta().status, 'ready')
    assert.deepEqual(counted, ['done', 'done'])
    assert.deepEqual(
      steps().filter((step) => step === 'before' || step === 'after'),
      ['before', 'after', 'before', 'after', 'before', 'after'],
    )
  })

  // A canvas says how its frames are before each version, or it'd be the message's doing.
  const nothing = async () => {}
  const save = async () => taken('layout')
  const layout = { path: 'canvas.json', save, changed: async () => false, restore: nothing }
  const ends = async (chat: Chat) => {
    await first(chat)
    const versions = steps().filter((step) => ['layout', 'before', 'after'].includes(step))
    assert.deepEqual(versions, ['layout', 'before', 'layout', 'after'])
  }
  await scene({ claude: {} }, ends, noVersions, layout)

  // It goes straight on after its answer, without a rest: that's the message's too, as a
  // paragraph of its own.
  await scene(
    {
      claude: {
        before: ['say:It ', 'say:runs.'],
        after: ['wait:go', 'say:Built.'],
        // Newer than Gui's own, as the user's may be, and not heard to be idle yet
        version: '99.0.1',
      },
    },
    async (chat) => {
      const { controller, turn, over } = chat
      controller.send('Start the build')
      await until('it answered', () => steps().includes('answered'))
      await sleep(100)
      assert.equal(turn()?.status, 'running')
      // However long nothing shows of it: it may think, or have others work for it.
      await look(1000)
      assert.equal(controller.busy, true)
      end('go')
      await over()
      assert.deepEqual(statuses(chat), ['Start the build: done'])
      const texts = turn()?.items.map((item) => (item.kind === 'text' ? item.text : item.kind))
      assert.deepEqual(texts, ['It runs.', 'Built.'])
      assert.deepEqual(counted, ['done'])
      assert.equal(steps().at(-1), 'after')
    },
  )

  // One ends just as the message's last version is taken: that's the message's too, and its
  // Undo has what was done.
  const late = slowVersions('after message 1')
  await scene(
    { claude: {} },
    async (chat) => {
      const { controller, turn, over } = chat
      controller.send('Start the build')
      await until('its last version', () => steps().includes('after'))
      wake(planFile, ['running', 'step', 'say:Built.', 'wait:go', 'idle'])
      await until('it went on', () => said(turn()?.items) === 'Built.')
      late.go()
      assert.equal(controller.busy, true)
      end('go')
      await over()
      assert.deepEqual(statuses(chat), ['Start the build: done'])
      assert.deepEqual(steps().slice(-2), ['idle', 'after'])
    },
    () => late.versions,
  )

  // Two that end close together: nothing it says is lost.
  await scene({ claude: {} }, async (chat) => {
    await first(chat)
    await goesOn(chat, ['say:One.', 'idle', 'running', 'say:Two.', 'idle', 'running', 'say:Three.'])
    await until('all of it', () => {
      const { turns } = chat.controller.snapshot()
      return turns.map((turn) => said(turn.items)).join('') === 'One.Two.Three.'
    })
    await chat.over()
    assert.ok(statuses(chat).every((status) => status.endsWith(': done')))
  })

  // It goes back to work again and again, each time while a version is taken: a message sent
  // meanwhile goes out all the same, after a message of the user's as after what it began itself.
  for (const own of [true, false]) {
    let again = false
    let shown = () => 0
    await scene(
      { claude: { after: own ? [] : ['wait:go'] } },
      async (chat) => {
        const { controller, turn, over } = chat
        shown = () => turn()?.items.length ?? 0
        if (own) {
          await first(chat)
          await goesOnFromVersion(chat, ['wait:go'])
        } else {
          controller.send('Start the build')
          await until('it answered', () => times('answered') === 1)
        }
        again = true
        replan({ claude: { before: ['say:Here it is.'] } })
        controller.send('And this')
        end('go')
        await until('the message went out', () => turn()?.prompt === 'And this')
        again = false
        await over()
        const before = own ? ['Start the build: done', '-: done'] : ['Start the build: done']
        assert.deepEqual(statuses(chat), [...before, 'And this: done'])
        assert.match(said(turn()?.items), /Here it is\.$/)
      },
      () => {
        const { snapshot, ...rest } = noVersions()
        return {
          ...rest,
          snapshot: async (message: string) => {
            const sha = await snapshot(message)
            if (!again || !message.startsWith('after')) return sha
            const items = shown()
            wake(planFile, ['running', 'step', 'pause:50', 'idle'])
            await until('it went on', () => shown() > items)
            return sha
          },
        }
      },
    )
  }

  // That message is then at an agent at work, whose adapter may take the end of that work for the
  // answer: it lasts until its own is there, and the next one waits for that.
  const during = slowVersions('after message 2')
  await scene(
    { claude: {} },
    async (chat) => {
      const { controller, turn, over } = chat
      await first(chat)
      await goesOnFromVersion(chat, ['wait:go'])
      replan({ claude: { before: ['wait:hook', 'say:Here it is.'] } })
      controller.send('And this')
      controller.send('And that')
      end('go')
      await until('its last version', () => times('after') === 2)
      wake(planFile, ['running', 'say:Built.', 'wait:more', 'answer', 'idle'])
      await until('it went on', () => said(turn()?.items) === 'Built.')
      during.go()
      await until('the message is there', () => times('prompt') === 2)
      end('more')
      await until('it seems answered', () => times('answered') === 2)
      await look()
      assert.deepEqual(statuses(chat).slice(1), ['-: done', 'And this: running'])
      end('hook')
      await until('the next message', () => controller.snapshot().turns.length === 4)
      assert.equal(said(controller.snapshot().turns[2].items), 'Here it is.')
      await over()
      assert.deepEqual(statuses(chat).slice(2), ['And this: done', 'And that: done'])
    },
    () => during.versions,
  )

  // Stop, just as it went on while the last version was taken, holds that message back, whether it
  // still works by the time the version is there or not.
  for (const rests of [false, true]) {
    const last = slowVersions('after message 2')
    await scene(
      { claude: {} },
      async (chat) => {
        const { controller, turn, meta, over } = chat
        await first(chat)
        await goesOnFromVersion(chat, ['wait:go'])
        controller.send('And this')
        end('go')
        await until('its last version', () => times('after') === 2)
        wake(planFile, ['running', 'say:Built.', rests ? 'wait:more' : 'hold:more', 'idle'])
        await until('it went on', () => said(turn()?.items) === 'Built.')
        const rested = times('idle')
        await controller.cancel()
        if (rests) {
          await until('it rests', () => times('idle') > rested)
          await sleep(50)
        }
        last.go()
        if (!rests) {
          await look()
          assert.equal(turn()?.status, 'running')
          end('more')
        }
        await over()
        assert.equal(turn()?.prompt, '')
        assert.equal(turn()?.stoppedByUser, true)
        assert.equal(meta().queue.length, 1)
        assert.equal(meta().queuePauseReason, 'stopped')
      },
      () => last.versions,
    )
  }

  // What it asks then is answered first, and a message still on its way into the reply before it
  // doesn't end this one either: nobody would see what the agent does.
  for (const steers of [false, true]) {
    const last = slowVersions(steers ? 'after message 1' : 'after message 2')
    await scene(
      { claude: { steers, before: steers ? ['wait:go'] : [] } },
      async (chat) => {
        const { controller, turn, over } = chat
        if (steers) {
          controller.send('Start the build')
          await until('it works', () => controller.meta.canSteer)
          controller.send('And this')
          controller.sendQueued(controller.meta.queue[0].id)
          await until('it was asked', () => times('steer') === 1)
        } else {
          await first(chat)
          await goesOnFromVersion(chat, ['wait:go'])
          controller.send('And this')
        }
        const { length } = controller.snapshot().turns
        end('go')
        await until('its last version', () => times('after') === length)
        wake(planFile, ['running', steers ? 'say:Built.' : 'ask', 'wait:more', 'say:Done.', 'idle'])
        const question = () => turn()?.items.find((item) => item.kind === 'permission')
        await until('it went on', () => !!question() || said(turn()?.items) === 'Built.')
        last.go()
        await look()
        assert.equal(turn()?.status, 'running')
        assert.equal(controller.snapshot().turns.length, length)
        if (steers) end('steer')
        else controller.respondPermission(turn()?.id ?? '', question()?.id ?? '', 'yes')
        end('more')
        await until('the message went out', () => controller.snapshot().turns.length > length)
        await over()
        assert.match(said(controller.snapshot().turns[length - 1].items), /Done\.$/)
        assert.equal(turn()?.prompt, 'And this')
        assert.equal(turn()?.status, 'done')
      },
      () => last.versions,
    )
  }

  // Stop reaches it, and holds back what waits.
  await scene({ claude: {} }, async (chat) => {
    const { root, controller, turn, meta, over } = chat
    await first(chat)
    await goesOn(chat, ['step', 'wait:go', 'write:late.txt=1'])
    controller.send('And this')
    await controller.cancel()
    await over()
    assert.equal(turn()?.status, 'cancelled')
    assert.equal(meta().queuePauseReason, 'stopped')
    assert.equal(existsSync(join(root, 'late.txt')), false)
    controller.sendQueuedNow()
    await until('the next message', () => controller.snapshot().turns.length === 3)
    await over()
    assert.equal(turn()?.status, 'done')
  })

  // Stopped, it goes straight on with a command that had ended by then: that's stopped too.
  await scene(
    { claude: { before: ['wait:never'], after: ['wait:go', 'write:late.txt=1'] } },
    async (chat) => {
      const { root, controller, over } = chat
      controller.send('Start the build')
      await until('it works', () => steps().includes('running'))
      await until('its prompt', () => controller.meta.status === 'working')
      await controller.cancel()
      await over()
      assert.deepEqual(statuses(chat), ['Start the build: cancelled'])
      assert.ok(steps().filter((step) => step.startsWith('cancel:')).length > 1)
      assert.equal(existsSync(join(root, 'late.txt')), false)
      assert.equal(controller.snapshot().meta.status, 'ready')
    },
  )

  // It may have written something before the first version was there: it can't be undone, and says so.
  const slow = slowVersions('before message 2')
  await scene(
    { claude: {} },
    async (chat) => {
      const { controller, turn, over } = chat
      await first(chat)
      const undoable = controller.lastUndoableTurnId()
      await goesOn(chat, ['step', 'say:Built.'])
      await until('it wrote', () => said(turn()?.items) === 'Built.')
      slow.go()
      await over()
      assert.equal(turn()?.status, 'done')
      assert.deepEqual(notices(turn()?.items), [NO_VERSION])
      assert.equal(controller.lastUndoableTurnId(), undoable)
    },
    () => slow.versions,
  )

  // Nor can one that begins while another tab's agent works on the folder, or a pull does.
  let busy = false
  await scene(
    { claude: {} },
    async (chat) => {
      await first(chat)
      busy = true
      await goesOn(chat, ['say:Built.'])
      await chat.over()
      assert.deepEqual(notices(chat.turn()?.items), [NO_VERSION])
      assert.equal(said(chat.turn()?.items), 'Built.')
      assert.equal(chat.turn()?.status, 'done')
    },
    () => ({
      ...noVersions(),
      turnSlot: () => ({
        ready: busy ? new Promise<void>(() => {}) : Promise.resolve(),
        release: () => {},
      }),
    }),
  )

  // Trust taken away since: it's stopped before it does anything, and says why.
  await scene({ claude: {} }, async (chat) => {
    const { root, controller, turn, meta, over } = chat
    await first(chat)
    const pid = agentPid()
    await untrust(root)
    await goesOn(chat, ['wait:go', 'write:late.txt=1'])
    await over()
    assert.equal(turn()?.status, 'cancelled')
    assert.match(notices(turn()?.items).join(), /^Not started: /)
    assert.equal(meta().status, 'idle')
    await until('the agent ended', () => !alive(pid))
    assert.equal(controller.snapshot().turns.length, 2)
    assert.equal(existsSync(join(root, 'late.txt')), false)
  })

  // A Claude Code newer than Gui's own may no longer say that it's idle, which looks as if it still
  // worked. Once the user has stopped it, its messages end with their answer, in any chat.
  const later = { version: '99.0.2', restless: true }
  await scene({ claude: { ...later, after: ['say:It runs.'] } }, async (chat) => {
    chat.controller.send('Start the server')
    await until('it answered', () => said(chat.turn()?.items) === 'It runs.')
    await stopInVain(chat)
    assert.deepEqual(statuses(chat), ['Start the server: cancelled'])
  })
  await scene({ claude: later }, async (chat) => {
    await first(chat)
    wake(planFile, ['running', 'step', 'state:running'])
    await until('it went on', () => times('running') === 3)
    // It says so after all: that's waited for again.
    replan({ claude: { ...later, restless: false } })
    chat.controller.send('And this')
    await until('it answered', () => times('idle') === 1)
    await chat.over()
    await goesOn(chat, ['wait:go'])
    await look()
    assert.deepEqual(statuses(chat), ['Start the build: done', 'And this: done', '-: running'])
    end('go')
    await chat.over()
  })

  // Not so for one that has said it before, nor for one as old as Gui's own: that one hung.
  await scene({ claude: { version: '99.0.3' } }, first)
  for (const version of ['99.0.3', '2.1.318']) {
    await scene({ claude: { version, restless: true } }, async (chat) => {
      chat.controller.send('Start the build')
      await until('it answered', () => times('answered') === 1)
      await stopInVain(chat)
      replan({ claude: { version, after: ['wait:go'] } })
      chat.controller.send('And this')
      await until('it answered again', () => times('answered') === 2)
      await look()
      assert.deepEqual(statuses(chat), ['Start the build: cancelled', 'And this: running'])
      end('go')
      await chat.over()
    })
  }

  // Nor for one that hung before its answer: the next message still waits for what it goes on with.
  const hung = { version: '99.0.4', restless: true, before: ['say:Let me', 'wait:never'] as Step[] }
  await scene({ claude: hung }, async (chat) => {
    chat.controller.send('Start the build')
    await until('it began', () => said(chat.turn()?.items) === 'Let me')
    await stopInVain(chat)
    replan({ claude: { version: hung.version, after: ['say:It runs.', 'wait:go', 'say:Built.'] } })
    chat.controller.send('And this')
    await until('it answered', () => said(chat.turn()?.items) === 'It runs.')
    await look()
    assert.deepEqual(statuses(chat), ['Start the build: cancelled', 'And this: running'])
    end('go')
    await chat.over()
    assert.equal(said(chat.turn()?.items), 'It runs.Built.')
  })

  // Or says it in another word.
  await scene({ claude: { after: ['state:resting'], restless: true } }, async (chat) => {
    await first(chat)
    assert.deepEqual(statuses(chat), ['Start the build: done'])
  })

  // It failed, and goes on all the same: nothing of that is lost.
  await scene(
    { claude: { fails: true, after: ['wait:go', 'asks', 'say:Built.'] } },
    async (chat) => {
      const { controller, turn, over } = chat
      controller.send('Start the build')
      await over()
      assert.equal(turn()?.status, 'error')
      end('go')
      await until('its own turn', () => controller.snapshot().turns.length === 2)
      await over()
      assert.equal(said(turn()?.items), 'Built.')
      assert.equal(turn()?.status, 'done')
    },
  )

  // Claude Code itself ends and its adapter doesn't say so, in a reply it began and in a message
  // it went on with: the reply failed, and the next message starts it anew.
  for (const own of [true, false]) {
    await scene({ claude: own ? {} : { after: ['step:begins', 'gone'] } }, async (chat) => {
      const { controller, turn, over } = chat
      if (own) {
        await first(chat)
        await goesOn(chat, ['step:begins', 'gone'])
      } else controller.send('Start the build')
      await until('the step', () => turn()?.items.some(({ kind }) => kind === 'tool') === true)
      await until('it is gone', () => times('gone') === 1)
      const pid = agentPid()
      await look()
      await over()
      assert.equal(turn()?.status, 'error')
      assert.match(turn()?.error ?? '', /stopped unexpectedly/)
      await until('its adapter ended', () => !alive(pid))
      replan({ claude: {} })
      controller.send('And this')
      await over()
      assert.equal(turn()?.status, 'done')
      assert.equal(times(`load:session-${pid}`), 1)
    })
  }

  // The agent quits meanwhile: nothing says that it was done.
  await scene({ claude: {} }, async (chat) => {
    await first(chat)
    await goesOn(chat, ['wait:go'])
    process.kill(agentPid())
    await chat.over()
    assert.equal(chat.turn()?.status, 'error')
    assert.match(chat.turn()?.error ?? '', /stopped unexpectedly/)
  })

  // A new chat ends the agent, and with it what still ran for the old one.
  await scene({ claude: {} }, async (chat) => {
    await first(chat)
    const pid = agentPid()
    assert.equal(await chat.controller.reset(), true)
    wake(planFile, ['running', 'say:Built.', 'idle'])
    await until('the agent ended', () => !alive(pid))
    assert.deepEqual(chat.controller.snapshot().turns, [])
    assert.equal(chat.controller.busy, false)
  })

  // Closed meanwhile, and opened again: the reply is there, cut off, and the agent can finish it.
  await scene({ claude: {} }, async (chat) => {
    await first(chat)
    await goesOn(chat, ['say:The build failed, so', 'wait:go'])
    await until('it said something', () => said(chat.turn()?.items) !== '')
    await chat.close()
    const saved = await history.loadHistory(chat.file)
    assert.ok(saved)
    assert.equal(lastMessageFor(saved)?.prompt, 'Start the build')
    const again = await open(chat.root, noVersions(), saved)
    try {
      assert.deepEqual(statuses(again), ['Start the build: done', '-: cancelled'])
      const cut = again.turn()
      assert.equal(cut?.interrupted, true)
      assert.equal(again.meta().resumeTurnId, cut?.id)
      assert.equal(again.controller.resume(cut?.id ?? ''), true)
      assert.equal(again.turn()?.followUp?.prompt, 'The build failed, so')
      await again.over()
      assert.equal(again.turn()?.status, 'done')
    } finally {
      await again.close()
    }
  })

  // It begins while an undo is under way: the undo goes on, and what's sent waits for both.
  let restoring = () => {}
  const restore = new Promise<boolean>((resolve) => {
    restoring = () => resolve(true)
  })
  await scene(
    { claude: {} },
    async (chat) => {
      const { controller, turn, over } = chat
      await first(chat)
      const undo = controller.restoreTurn(turn()?.id ?? '')
      await goesOn(chat, ['say:Built.', 'wait:go'])
      await until('it has no version', () => notices(turn()?.items).length > 0)
      restoring()
      await undo
      assert.equal(controller.snapshot().turns[0].reverted, true)
      assert.equal(controller.busy, true)
      controller.send('And this')
      assert.equal(controller.meta.queue.length, 1)
      end('go')
      await until('the message went out', () => controller.snapshot().turns.length === 3)
      await over()
      assert.deepEqual(statuses(chat), ['Start the build: done', '-: done', 'And this: done'])
      assert.deepEqual(notices(controller.snapshot().turns[1].items), [NO_VERSION])
    },
    () => ({
      ...noVersions(),
      hasCommits: () => restore,
      changes: async () => ({ all: [], edited: [] }),
      restore: async () => [],
    }),
  )

  // Undo, with real files: what the user changed since the message is theirs, and stays, and what
  // a hook writes long after the last word is Claude's. Redo outlives a reply that changed nothing,
  // and goes with one that did, or may have. Compacting the chat between messages is no reply.
  let full = false
  await scene(
    { claude: { before: ['step', 'write:page=1'] } },
    async (chat) => {
      const { root, controller, turn, over } = chat
      const has = (file: string) =>
        existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : null
      await first(chat)
      writeFileSync(join(root, 'mine'), 'mine')
      writeFileSync(join(root, 'page'), '1 mine')
      await goesOnFromVersion(chat, ['wait:go', 'step', 'write:page=2', 'wait:hook', 'write:new=2'])
      end('go')
      await until('it wrote', () => times('wrote:page') === 2)
      await look(2)
      end('hook')
      await over()
      const own = turn()
      assert.deepEqual(own?.changes?.map(({ path }) => path).sort(), ['new', 'page'])
      await controller.restoreTurn(own?.id ?? '')
      assert.deepEqual([has('page'), has('new'), has('mine')], ['1 mine', null, 'mine'])
      const rests: string[] = []
      controller.on('threadIdle', ({ id }) => rests.push(id))
      wake(planFile, ['state:running', 'compacts', 'idle'])
      await until('it compacted', () => steps().at(-1) === 'idle')
      for (const unsaved of [false, true]) {
        full = unsaved
        await goesOn(chat, ['compacts', 'say:Nothing to do.'])
        await over()
        assert.deepEqual(notices(turn()?.items), unsaved ? [NO_VERSION] : [])
        assert.deepEqual(controller.meta.redoTurnIds, [own?.id])
      }
      assert.deepEqual(statuses(chat), ['Start the build: done', ...Array(3).fill('-: done')])
      assert.equal(rests.length, 2)
      full = false
      await controller.redo()
      assert.deepEqual([has('page'), has('new'), has('mine')], ['2', '2', 'mine'])
      await controller.restoreTurn(own?.id ?? '')
      await goesOnFromVersion(chat, ['wait:more', 'step', 'write:other=3'])
      end('more')
      await over()
      assert.deepEqual(controller.meta.redoTurnIds, [])
      assert.deepEqual([has('page'), has('other')], ['1 mine', '3'])
      await controller.restoreTurn(turn()?.id ?? '')
      assert.equal(controller.meta.redoTurnIds.length, 1)
      full = true
      await goesOn(chat, ['step'])
      await over()
      assert.deepEqual(controller.meta.redoTurnIds, [])
    },
    (root) => {
      const checkpoints = new Checkpoints(root, join(userData, 'store'))
      const take = checkpoints.snapshot.bind(checkpoints)
      checkpoints.snapshot = async (message) => {
        if (full) throw new Error('The disk is full')
        const sha = await take(message)
        taken(message)
        return sha
      }
      return checkpoints
    },
  )

  // What it does between a reply and the message that went out meanwhile is in one of the two:
  // Undo takes it back, and Redo brings it back, with nothing to ask. No other tab's agent gets
  // the folder in between.
  let begun = () => false
  await scene(
    { claude: { before: ['step', 'write:page=1'] } },
    async (chat) => {
      const { root, controller, turn, over } = chat
      const files = () =>
        ['page', 'gap', 'late'].map((file) =>
          existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : null,
        )
      begun = () => turn()?.items.some((i) => i.kind === 'tool' && !i.endedAt) === true
      await first(chat)
      await goesOnFromVersion(chat, ['wait:go', 'step', 'write:page=2'])
      replan({ claude: { before: ['step', 'write:page=4'] } })
      controller.send('And this')
      const other = new Checkpoints(root, join(userData, 'gaps')).turnSlot()
      let free = false
      void other.ready.then(() => {
        free = true
      })
      end('go')
      await until('the message went out', () => controller.snapshot().turns.length === 3)
      const [, own] = controller.snapshot().turns
      const step = () => own.items.findLast((item) => item.kind === 'tool')?.status
      assert.equal(own.status, 'done')
      assert.equal(step(), 'in_progress')
      await sleep(50)
      assert.equal(free, false)
      end('more')
      await over()
      await other.ready
      other.release()
      assert.equal(step(), 'completed')
      assert.deepEqual(
        own.changes?.map(({ path }) => path),
        ['page'],
      )
      const { changes, items } = turn() ?? {}
      assert.deepEqual(changes?.map(({ path }) => path).sort(), ['gap', 'late', 'page'])
      assert.deepEqual(notices(items), [])
      assert.deepEqual(files(), ['4', '3', '3'])
      await controller.restoreTurn(turn()?.id ?? '')
      assert.deepEqual(files(), ['2', null, null])
      await controller.redo()
      assert.deepEqual(files(), ['4', '3', '3'])
      await controller.restoreTurn(own.id)
      assert.deepEqual(files(), ['1', null, null])
      await controller.redo()
      assert.deepEqual(files(), ['4', '3', '3'])
    },
    (root) => {
      const checkpoints = new Checkpoints(root, join(userData, 'gaps'))
      const take = checkpoints.snapshot.bind(checkpoints)
      checkpoints.snapshot = async (message) => {
        const sha = await take(message)
        taken(message)
        if (message === 'after message 2') {
          const steps: Step[] = ['step:begins', 'write:gap=3', 'wait:more', 'write:late=3']
          wake(planFile, ['running', ...steps, 'step:ends', 'idle'])
          await until('it wrote', () => times('wrote:gap') === 1 && begun())
        }
        return sha
      }
      return checkpoints
    },
  )
  console.log('What the agent does by itself passed.')
} finally {
  await cleanUp()
}
process.exit(0)
