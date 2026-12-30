import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * An ACP agent for tests of when Gui starts one, and of what goes on after it has answered. It
 * logs each step to FAKE_LOG, and does as FAKE_PLAN, a JSON file read as it starts and with each
 * message, says.
 */
export interface FakePlan {
  /** How long it takes to answer `initialize` */
  startMs?: number
  /** Never answers `initialize` */
  hang?: boolean
  /** Says this by itself as a chat starts, before its first reply, as Pi's adapter does */
  greets?: string
  /** Exits instead of answering `session/new` */
  crash?: boolean
  /** Has forgotten every earlier session */
  forgets?: boolean
  /**
   * A message starts a subagent ('helper'), which goes on once the agent has answered, until
   * it's cancelled or the test says it's done, with a file named after FAKE_PLAN's (`finish`)
   */
  subagent?: {
    /** It asks for permission first */
    asks?: boolean
    /** It starts one of its own ('nested'), which goes on after it */
    nested?: boolean
    /** The agent only announces it: never says that it works, nor that it's done */
    quiet?: boolean
    /** The agent works too, and only answers once it's cancelled: before the helper has ended */
    busy?: boolean
    /** With `busy`: it only starts as the agent is cancelled, and goes on until it is too */
    late?: boolean
    /** How long it takes to end once it's cancelled */
    endMs?: number
    /** Codex itself crashes when the test ends its work, and its adapter loses sight of it */
    lost?: boolean
  }
  /** The agent answers a message with an error: `It broke`, or this in its data, as Codex does */
  fails?: boolean | string
  /** It isn't signed in, and says so as the chat starts or once it has a message, after `says` */
  signedOut?: 'start' | 'turn'
  says?: string
  /** Once it has a session it reads no more, until the test says so ('hear') */
  deaf?: boolean
  /**
   * It says when it works and when it rests, as Claude Code does, and goes on by itself when told
   * to (`wake`). What it does before it answers a message, and straight after; `restless`, it
   * never says that it rests then. One sent while it goes on by itself comes next, before it
   * rests. `fails`: the answer is an error. `version`: which one it is. `steers`: it offers to take
   * a message into its reply, and once the test says so ('steer'), can't.
   */
  claude?: {
    before?: Step[]
    after?: Step[]
    restless?: boolean
    fails?: boolean
    version?: string
    steers?: boolean
  }
}

/**
 * What the agent does by itself, one after the other until it's cancelled: say it's at work or at
 * rest (or another `state`), that it asks its model (as it does right after `running`) or that its
 * adapter `compacts` the chat, say something, show a step, whole or as it begins and ends, ask to
 * write, write a file, read no more until the test says so (`deaf`; `hear`), or wait for the test (`finish`; `hold`: even when cancelled) or for some
 * milliseconds (`pause`). `sends`: any one message, as JSON, about this session unless it names
 * another, also once it's cancelled. `answer`:
 * its adapter takes the end of this work for the answer to a message sent meanwhile. `gone`:
 * Claude Code itself has ended and only its adapter is left.
 */
export type Step =
  | 'running'
  | 'idle'
  | 'asks'
  | 'compacts'
  | `state:${string}`
  | 'step'
  | 'step:begins'
  | 'step:ends'
  | 'answer'
  | 'ask'
  | 'gone'
  | 'deaf'
  | `say:${string}`
  | `sends:${string}`
  | `write:${string}`
  | `wait:${string}`
  | `hold:${string}`
  | `pause:${number}`

/** The file that ends the work of subagent `id`, or a wait for `id`. */
export const finish = (plan: string, id: string) => `${plan}.${id}`

/** Has the agent go on by itself, as Claude does when a command it left running ends. */
export function wake(plan: string, steps: Step[]) {
  writeFileSync(`${plan}.next`, JSON.stringify(steps))
  renameSync(`${plan}.next`, `${plan}.wake`)
}

if (import.meta.main) {
  const log = (step: string) =>
    appendFileSync(process.env.FAKE_LOG ?? '', `${step} ${process.pid}\n`)
  const read = () => JSON.parse(readFileSync(process.env.FAKE_PLAN ?? '', 'utf8')) as FakePlan
  let plan = read()
  const write = (message: object) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  /** What each session's cancel, and each question's answer, sets off */
  const cancels = new Map<string, () => void>()
  const answers = new Map<string, () => void>()
  // As codex-acp sends it: how a subagent is doing comes on the session that started it.
  const report = (parent: string, sessionId: string, state?: object) =>
    write({
      method: 'session/update',
      params: {
        sessionId: parent,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId,
          capabilities: { cancel: {} },
          ...(state ? { state } : {}),
        },
      },
    })
  const work = async (parent: string, sessionId: string) => {
    let stopReason: string | null = null
    cancels.set(sessionId, () => {
      stopReason = 'cancelled'
    })
    while (!stopReason) {
      await sleep(10)
      if (existsSync(finish(process.env.FAKE_PLAN ?? '', sessionId))) stopReason ??= 'end_turn'
    }
    if (stopReason === 'cancelled') await sleep(plan.subagent?.endMs ?? 0)
    log(`end:${sessionId}`)
    const { lost } = plan.subagent ?? {}
    report(parent, sessionId, lost ? { state: 'unknown' } : { state: 'idle', stopReason })
  }
  const help = async (root: string, helper: NonNullable<FakePlan['subagent']>) => {
    if (helper.quiet) return
    if (helper.asks) {
      const answer = new Promise<void>((resolve) => answers.set('ask', resolve))
      write({
        id: 'ask',
        method: 'session/request_permission',
        params: {
          sessionId: 'helper',
          toolCall: { toolCallId: 'write', title: 'Write a file', kind: 'execute' },
          options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
        },
      })
      await answer
    }
    if (helper.nested) report('helper', 'nested', { state: 'running' })
    await work(root, 'helper')
    if (helper.nested) await work('helper', 'nested')
  }
  const update = (sessionId: string, update: object) =>
    write({ method: 'session/update', params: { sessionId, update } })
  const tell = (sessionId: string, message: object) =>
    write({
      method: '_claude/sdkMessage',
      params: { sessionId, message: { type: 'system', ...message } },
    })
  let messages = 0
  let gone = false
  type Message = { id: unknown; take: (id: unknown, cancelled: boolean) => Promise<void> }
  /** The message it's on, or was last */
  let conversing = Promise.resolve()
  /** Messages sent while it goes on by itself, which it takes up before it rests; else null */
  let waiting = null as Message[] | null
  /** Takes them up, one after the other; whether there were any. */
  const takeUp = async (cancelled: boolean) => {
    const messages = waiting ?? []
    waiting = null
    for (const { id, take } of messages) await take(id, cancelled)
    return messages.length > 0
  }
  /** Does `steps`; whether it was cancelled first, which leaves out the rest. */
  const act = async (sessionId: string, steps: Step[], byItself = false) => {
    const messageId = `message-${++messages}`
    let cancelled = false
    const outer = cancels.get(sessionId)
    cancels.set(sessionId, () => {
      cancelled = true
    })
    for (const step of steps) {
      const [what] = step.split(':', 1)
      const detail = step.slice(what.length + 1)
      if (gone) await new Promise(() => {})
      if (byItself && what === 'running') {
        waiting ??= []
        await conversing
      }
      if (what === 'running' || what === 'idle' || what === 'state') {
        if (byItself && what === 'idle' && (await takeUp(cancelled))) continue
        const state = detail || what
        // Logged first, so it stands before whatever Gui does about it.
        log(state)
        tell(sessionId, { subtype: 'session_state_changed', state })
        if (what !== 'running') continue
        const claude_code_version = plan.claude?.version ?? '2.1.296'
        tell(sessionId, { subtype: 'init', claude_code_version })
        tell(sessionId, { subtype: 'status', status: 'requesting' })
      } else if (what === 'sends') {
        const { method, params } = JSON.parse(detail)
        write({ method, params: { sessionId, ...params } })
      } else if (cancelled) continue
      else if (what === 'asks') tell(sessionId, { subtype: 'status', status: 'requesting' })
      else if (what === 'compacts') {
        tell(sessionId, { subtype: 'status', status: 'compacting' })
        const toolCallId = 'compact'
        const title = 'Compact conversation'
        const call = { toolCallId, title, kind: 'think', status: 'in_progress' }
        update(sessionId, { sessionUpdate: 'tool_call', ...call })
        update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' })
        update(sessionId, { sessionUpdate: 'usage_update', used: 1, size: 200_000 })
        log('compacted')
      } else if (what === 'gone') {
        gone = true
        log('gone')
      } else if (what === 'deaf') void goDeaf()
      else if (what === 'say')
        update(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          messageId,
          content: { type: 'text', text: detail },
        })
      else if (what === 'step')
        update(sessionId, {
          sessionUpdate: detail === 'ends' ? 'tool_call_update' : 'tool_call',
          toolCallId: detail ? 'step' : `step-${Math.random()}`,
          title: 'Write a file',
          kind: 'edit',
          status: detail === 'begins' ? 'in_progress' : 'completed',
        })
      else if (what === 'answer')
        for (const message of waiting ?? []) {
          log('answered')
          write({ id: message.id, result: { stopReason: 'end_turn' } })
          message.id = null
        }
      else if (what === 'pause') await sleep(Number(detail))
      else if (what === 'ask') {
        const answer = new Promise<void>((resolve) => answers.set('ask', resolve))
        write({
          id: 'ask',
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: { toolCallId: 'write', title: 'Write a file', kind: 'execute' },
            options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
          },
        })
        await answer
      } else if (what === 'write') {
        const [file, text] = detail.split('=')
        writeFileSync(file, text)
        log(`wrote:${file}`)
      } else {
        while (
          (what === 'hold' || !cancelled) &&
          !existsSync(finish(process.env.FAKE_PLAN ?? '', detail))
        )
          await sleep(10)
      }
    }
    if (byItself) await takeUp(cancelled)
    if (outer) cancels.set(sessionId, outer)
    else cancels.delete(sessionId)
    return cancelled
  }
  const converse = async (
    id: unknown,
    sessionId: string,
    claude: NonNullable<FakePlan['claude']>,
    stopped = false,
  ) => {
    const cancelled = await act(sessionId, stopped ? [] : ['running', ...(claude.before ?? [])])
    // Null: answered already, by the end of what it did by itself.
    if (id !== null) {
      log('answered')
      write(
        claude.fails
          ? { id, error: { code: -32603, message: 'It broke' } }
          : { id, result: { stopReason: stopped || cancelled ? 'cancelled' : 'end_turn' } },
      )
    }
    const after = stopped ? [] : (claude.after ?? [])
    await act(sessionId, [...after, ...(claude.restless ? [] : ['idle' as const])])
  }
  const listen = async (sessionId: string) => {
    const file = `${process.env.FAKE_PLAN}.wake`
    for (;;) {
      await sleep(10)
      if (!existsSync(file)) continue
      const steps: Step[] = JSON.parse(readFileSync(file, 'utf8'))
      rmSync(file)
      await act(sessionId, steps, true)
    }
  }
  /** Leaves what it's sent in the pipe. */
  const goDeaf = async () => {
    process.stdin.pause()
    log('deaf')
    while (!existsSync(finish(process.env.FAKE_PLAN ?? '', 'hear'))) await sleep(10)
    process.stdin.resume()
  }
  log('start')
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line) continue
    const { id, method, params, result } = JSON.parse(line)
    if (!method) {
      log(`answer:${result?.outcome?.optionId ?? result?.outcome?.outcome}`)
      answers.get(id)?.()
    } else if (method === 'initialize') {
      if (plan.hang) continue
      await sleep(plan.startMs ?? 0)
      const _meta = { steering: { supported: plan.claude?.steers === true } }
      const agentCapabilities = { loadSession: true, promptCapabilities: { image: true } }
      write({ id, result: { protocolVersion: 1, agentCapabilities, _meta } })
    } else if (method === 'session/new') {
      if (plan.crash) process.exit(1)
      if (plan.signedOut === 'start') {
        write({ id, error: { code: -32000, message: 'Authentication required' } })
        continue
      }
      log('new')
      const _meta = plan.greets ? { piAcp: { startupInfo: plan.greets } } : undefined
      write({ id, result: { sessionId: `session-${process.pid}`, _meta } })
      if (plan.greets) {
        const content = { type: 'text', text: plan.greets }
        update(`session-${process.pid}`, { sessionUpdate: 'agent_message_chunk', content })
      }
      if (plan.claude) void listen(`session-${process.pid}`)
      if (plan.deaf) void goDeaf()
    } else if (method === 'session/load') {
      log(`load:${params.sessionId}`)
      write(
        plan.forgets
          ? { id, error: { code: -32000, message: 'No such session' } }
          : { id, result: {} },
      )
    } else if (method === 'session/prompt') {
      log('prompt')
      plan = read()
      writeFileSync(`${process.env.FAKE_PLAN}.got`, JSON.stringify(params.prompt))
      if (plan.says) {
        const content = { type: 'text', text: plan.says }
        update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content })
      }
      if (plan.signedOut) {
        write({ id, error: { code: -32000, message: 'Authentication required' } })
        continue
      }
      const { claude } = plan
      if (claude) {
        const take = (id: unknown, cancelled: boolean) =>
          converse(id, params.sessionId, claude, cancelled)
        if (waiting) waiting.push({ id, take })
        else conversing = take(id, false)
        continue
      }
      const { subagent } = plan
      const late = subagent?.late
      const start = () =>
        report(params.sessionId, 'helper', subagent?.quiet ? undefined : { state: 'running' })
      if (subagent && !late) start()
      const answer = (stopReason: string) => write({ id, result: { stopReason } })
      if (typeof plan.fails === 'string')
        write({
          id,
          error: { code: -32603, message: 'Internal error', data: { message: plan.fails } },
        })
      else if (plan.fails) write({ id, error: { code: -32603, message: 'It broke' } })
      else if (subagent?.busy)
        cancels.set(params.sessionId, () => {
          if (late) start()
          answer('cancelled')
          if (late) void help(params.sessionId, subagent)
        })
      else answer('end_turn')
      if (subagent && !late) void help(params.sessionId, subagent)
    } else if (method === '_session/steering') {
      log('steer')
      const answer = () => write({ id, result: { outcome: 'promptRequired' } })
      void act('steer', ['wait:steer']).then(answer)
    } else if (method === 'session/cancel') {
      log(`cancel:${params.sessionId}`)
      // Cancelling the agent's own session ends what it started, as Codex does.
      const own = cancels.get(params.sessionId)
      for (const cancel of own ? [own] : cancels.values()) cancel()
    } else if (gone) write({ id, error: { code: -32002, message: 'Resource not found' } })
    else if (method === 'session/set_config_option')
      write({ id, error: { code: -32602, message: `Unknown config option: ${params.configId}` } })
    else if (id !== undefined) write({ id, result: {} })
  }
}
