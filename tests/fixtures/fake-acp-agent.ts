import { appendFileSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * An ACP agent for tests of when Gui starts one. It logs each step to FAKE_LOG, and does as
 * FAKE_PLAN, a JSON file read as it starts, says.
 */
export interface FakePlan {
  /** How long it takes to answer `initialize` */
  startMs?: number
  /** Never answers `initialize` */
  hang?: boolean
  /** Exits instead of answering `session/new` */
  crash?: boolean
  /** Has forgotten every earlier session */
  forgets?: boolean
}

if (import.meta.main) {
  const log = (step: string) =>
    appendFileSync(process.env.FAKE_LOG ?? '', `${step} ${process.pid}\n`)
  const plan = JSON.parse(readFileSync(process.env.FAKE_PLAN ?? '', 'utf8')) as FakePlan
  const write = (message: object) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  log('start')
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line) continue
    const { id, method, params } = JSON.parse(line)
    if (method === 'initialize') {
      if (plan.hang) continue
      await sleep(plan.startMs ?? 0)
      write({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
    } else if (method === 'session/new') {
      if (plan.crash) process.exit(1)
      log('new')
      write({ id, result: { sessionId: `session-${process.pid}` } })
    } else if (method === 'session/load') {
      log(`load:${params.sessionId}`)
      write(
        plan.forgets
          ? { id, error: { code: -32000, message: 'No such session' } }
          : { id, result: {} },
      )
    } else if (method === 'session/prompt') {
      log('prompt')
      write({ id, result: { stopReason: 'end_turn' } })
    } else if (id !== undefined) write({ id, result: {} })
  }
}
