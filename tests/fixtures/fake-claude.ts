import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { finish } from './fake-acp-agent'

/**
 * Claude Code behind its adapter, as far as its modes and what it refuses go: in Auto its own
 * safety check decides, and in Manual (`default`) it asks. It logs each step to FAKE_LOG, and does
 * as FAKE_PLAN, a JSON file read with each message, says.
 */
export interface ClaudePlan {
  /** What a message has it do, one after the other */
  does: Act[]
  /** Its safety check runs in this session */
  check?: boolean
  /** It takes another mode only once the test says so ('more') */
  slow?: boolean
  /**
   * It has no auto mode: turned off in its settings ('none'), or not for this account, which it only
   * says when it's asked for that mode ('refused')
   */
  auto?: 'none' | 'refused'
  /**
   * How its warning that the check is missing differs: the refusal follows only once the test says
   * so ('hear'), it gets ahead of the warning's text, or this Claude Code puts no mark on it.
   */
  warning?: 'slow' | 'overtaken' | 'unmarked'
}

/**
 * `says`: a bit of its answer, and `writes`: of the message named before the `=`. `warns`: a
 * warning of Claude Code's own, about something else or, with no refusal after it, the missing check. `run`: something that needs its check, or a yes. `denied`: something else is in the way, a deny
 * rule, the check's own no, an outage, or a Claude Code that has no code for its missing check.
 * `plan` starts planning, which `approve` asks to end. `wait`: for the test (`finish`). `tells`:
 * one more message of Claude Code's own, as JSON.
 */
export type Act =
  | `says:${string}`
  | `writes:${string}=${string}`
  | `warns:${keyof typeof WARNINGS}`
  | `run:${string}`
  | `denied:${keyof typeof DENIALS}`
  | 'plan'
  | 'approve'
  | `wait:${string}`
  | `tells:${string}`

const NO_CHECK =
  'Auto mode is unavailable: its safety check does not run for this session, so Bash was not run.'
export const WARNINGS = {
  noCheck:
    "Auto mode can't check actions in this session. Nobody can be asked to approve actions in this session, so every action that needs the check is refused.",
  stopped:
    "Auto mode can't check actions in this session, so Claude stopped after a run of responses whose actions were refused.",
  other: "We're changing auto mode to no longer charge for classifier requests.",
}
/** Such a warning in the chat, as the adapter words it. */
export const warningText = (which: keyof typeof WARNINGS) =>
  `\n\n> **Warning:** ${WARNINGS[which]}\n\n`
const DENIALS = {
  rule: { decision_reason_type: 'rule', message: 'Permission to use Bash has been denied.' },
  check: { decision_reason_type: 'classifier', message: 'Denied by auto mode: looks risky.' },
  outage: {
    decision_reason_type: 'classifier',
    decision_reason_code: 'auto_mode_stop_no_verdict',
    message: 'Auto mode is unavailable: the server returned no safety verdict.',
  },
  other: { decision_reason_type: 'classifier', message: NO_CHECK },
}
const MODES = ['default', 'acceptEdits', 'plan', 'auto']
/** The adapter's answers to a plan, and the mode each goes on in. "Allow" in Gui is the first. */
const PLAN_ANSWERS: Record<string, string> = {
  'exit-plan-default': 'default',
  'exit-plan-auto': 'auto',
}
/** Refusals in a row that end the turn */
const TOO_MANY = 10

if (import.meta.main) {
  const planFile = process.env.FAKE_PLAN ?? ''
  const log = (step: string) =>
    appendFileSync(process.env.FAKE_LOG ?? '', `${step} ${process.pid}\n`)
  const read = () => JSON.parse(readFileSync(planFile, 'utf8')) as ClaudePlan
  let sessionId = `session-${process.pid}`
  const write = (message: object) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  let mode = read().auto ? 'default' : 'auto'
  let checksPlans = true
  let refusals = 0
  let cancelled = false
  let warned = false
  let heard: { type: string; subtype?: string }[] = []
  const answers = new Map<unknown, (option: string | null) => void>()
  const configOptions = () => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: mode,
      options: MODES.filter((value) => value !== 'auto' || read().auto !== 'none').map((value) => ({
        value,
        name: value,
      })),
    },
  ]
  const setMode = (next: string) => {
    mode = next
    log(`mode:${mode}`)
  }
  /** Claude Code's own messages, of which the adapter passes on those it was asked for. */
  const says = (told: { type?: string; subtype?: string; [more: string]: unknown }) => {
    const message = { type: 'system', ...told }
    const wanted = heard.some(
      ({ type, subtype }) =>
        type === message.type && (subtype === undefined || subtype === message.subtype),
    )
    if (wanted) write({ method: '_claude/sdkMessage', params: { sessionId, message } })
  }
  const writes = (text: string, more: object = {}) => {
    const content = { type: 'text', text }
    const update = { sessionUpdate: 'agent_message_chunk', content, ...more }
    write({ method: 'session/update', params: { sessionId, update } })
  }
  const warns = (which: keyof typeof WARNINGS, marked = true) => {
    const tag = marked && which === 'noCheck' ? { tag: 'auto_mode_no_server_check' } : {}
    says({ subtype: 'informational', content: WARNINGS[which], level: 'warning', ...tag })
    const text = () =>
      writes(warningText(which), {
        _meta: { claudeCode: { kind: 'informational', level: 'warning' } },
      })
    return text
  }
  const denied = (why: object) => {
    log('denied')
    says({ subtype: 'permission_denied', tool_name: 'Bash', ...why })
  }
  const waitFor = async (id: string) => {
    while (!cancelled && !existsSync(finish(planFile, id))) await sleep(10)
  }
  let asked = 0
  const ask = (kind: string, title: string, options: [string, string][]) => {
    const id = `ask-${++asked}`
    write({
      id,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { toolCallId: id, title, kind },
        options: options.map(([optionId, kind]) => ({ optionId, name: optionId, kind })),
      },
    })
    return new Promise<string | null>((resolve) => answers.set(id, resolve))
  }
  const run = async (what: string, check: boolean) => {
    // Planning goes by the check too, whatever the mode before it, unless the session turned that off.
    if (mode === 'auto' || (mode === 'plan' && checksPlans)) {
      if (check) return log(`ran:${what}`)
      const { warning } = read()
      const text = warned ? null : warns('noCheck', warning !== 'unmarked')
      warned = true
      if (warning !== 'overtaken') text?.()
      if (text && warning === 'slow') {
        log('warned')
        await waitFor('hear')
      }
      const stop = ++refusals === TOO_MANY ? 'stop_' : ''
      denied({
        decision_reason_type: 'classifier',
        decision_reason_code: `auto_mode_${stop}no_check_in_session`,
        message: NO_CHECK,
      })
      if (warning === 'overtaken') text?.()
      if (stop) warns('stopped')()
      return
    }
    refusals = 0
    const options: [string, string][] = [
      ['yes', 'allow_once'],
      ['always', 'allow_always'],
      ['no', 'reject_once'],
    ]
    const answer = await ask('execute', what, options)
    log(`${answer === 'yes' ? 'ran' : 'left'}:${what}`)
  }
  const converse = async (id: unknown) => {
    const { does, check = false } = read()
    cancelled = false
    refusals = 0
    says({ subtype: 'session_state_changed', state: 'running' })
    for (const act of does) {
      if (cancelled || refusals === TOO_MANY) break
      const [what] = act.split(':', 1)
      const detail = act.slice(what.length + 1)
      if (what === 'says') writes(detail, { messageId: 'answer' })
      else if (what === 'writes') {
        const [messageId, text] = detail.split('=')
        writes(text, { messageId })
      } else if (what === 'warns') warns(detail as keyof typeof WARNINGS)()
      else if (what === 'run') await run(detail, check)
      else if (what === 'denied') denied(DENIALS[detail as keyof typeof DENIALS])
      else if (what === 'wait') await waitFor(detail)
      else if (what === 'tells') {
        says(JSON.parse(detail))
        log('told')
      } else {
        const options: [string, string][] = [['exit-plan-default', 'allow_once']]
        if (read().auto !== 'none') options.push(['exit-plan-auto', 'allow_always'])
        const answer = what === 'plan' ? null : await ask('switch_mode', 'Plan', options)
        setMode(what === 'plan' ? 'plan' : (PLAN_ANSWERS[answer ?? ''] ?? mode))
        const update = { sessionUpdate: 'config_option_update', configOptions: configOptions() }
        write({ method: 'session/update', params: { sessionId, update } })
      }
    }
    says({ subtype: 'session_state_changed', state: 'idle' })
    write(
      refusals === TOO_MANY
        ? { id, error: { code: -32603, message: 'Internal error' } }
        : { id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } },
    )
  }
  const change = async (id: unknown, value: string) => {
    if (read().slow) {
      log('asked for a mode')
      while (!existsSync(finish(planFile, 'more'))) await sleep(10)
    }
    if (value === 'auto' && read().auto === 'refused') {
      const message = 'Cannot set permission mode to auto: auto mode is unavailable for your plan'
      return write({ id, error: { code: -32603, message } })
    }
    setMode(value)
    write({ id, result: { configOptions: configOptions() } })
  }
  log('start')
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line) continue
    const { id, method, params, result } = JSON.parse(line)
    if (!method) answers.get(id)?.(result?.outcome?.optionId ?? null)
    else if (method === 'initialize')
      write({
        id,
        result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
      })
    else if (method === 'session/new' || method === 'session/resume') {
      if (method === 'session/resume') {
        sessionId = params.sessionId
        log('resumed')
      }
      const { options, emitRawSDKMessages } = params._meta.claudeCode
      const { settings } = options
      heard = emitRawSDKMessages
      checksPlans = settings.useAutoModeDuringPlan !== false
      write({ id, result: { sessionId, configOptions: configOptions() } })
    } else if (method === 'session/prompt') {
      const command = /^\/(?:clear|reset|new)(?!\S)/.exec(params.prompt.at(-1).text)?.[0]
      const message = `Invalid request: ${command} would start a new conversation`
      if (command) write({ id, error: { code: -32600, message } })
      else void converse(id)
    } else if (method === 'session/set_config_option') void change(id, params.value)
    else if (method === 'session/cancel') {
      log('cancel')
      cancelled = true
      for (const answer of answers.values()) answer(null)
    } else if (id !== undefined) write({ id, result: {} })
  }
}
