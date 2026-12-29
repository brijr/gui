import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline'

/**
 * What an agent does with one message, in order: it writes, deletes, moves or runs git in
 * a folder, and says so as an agent does, with a step for each, unless `quiet` (as a command
 * does). `fails`: the step says that it failed, and nothing is done. `reads` only reads.
 */
export type Edit =
  | { write: string; text: string; quiet?: boolean; fails?: boolean }
  | { remove: string; quiet?: boolean }
  | { move: string; to: string }
  | { reads: string }
  | { git: string; args: string[] }

// An ACP agent that does as EDIT_PLAN, a JSON file of `Edit`s read with each message, says.
if (import.meta.main) {
  const send = (message: object) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  let steps = 0
  const does = (sessionId: string, root: string, edit: Edit) => {
    const at = (path: string) => resolve(root, path)
    const say = (kind: string, path: string, status = 'completed') => {
      const toolCallId = `step-${++steps}`
      const locations = [{ path: at(path), line: 3 }]
      const begun = { toolCallId, title: `${kind} ${path}`, kind, status: 'pending', locations }
      const updates = [
        { sessionUpdate: 'tool_call', ...begun },
        { sessionUpdate: 'tool_call_update', toolCallId, status },
      ]
      for (const update of updates)
        send({ method: 'session/update', params: { sessionId, update } })
    }
    if ('write' in edit) {
      if (!edit.fails) {
        mkdirSync(dirname(at(edit.write)), { recursive: true })
        writeFileSync(at(edit.write), edit.text)
      }
      if (!edit.quiet) say('edit', edit.write, edit.fails ? 'failed' : 'completed')
    } else if ('remove' in edit) {
      rmSync(at(edit.remove), { recursive: true })
      if (!edit.quiet) say('delete', edit.remove)
    } else if ('move' in edit) {
      renameSync(at(edit.move), at(edit.to))
      say('move', edit.to)
    } else if ('reads' in edit) {
      readFileSync(at(edit.reads))
      say('read', edit.reads)
    } else {
      execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a.a', ...edit.args], {
        cwd: at(edit.git),
        stdio: 'ignore',
      })
    }
  }
  let root = ''
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined || !method) continue
    if (method === 'initialize') {
      const agentCapabilities = { promptCapabilities: { image: true } }
      send({ id, result: { protocolVersion: 1, agentCapabilities, authMethods: [] } })
    } else if (method === 'session/new') {
      root = params.cwd
      send({ id, result: { sessionId: 'edits' } })
    } else if (method === 'session/prompt') {
      const plan: Edit[] = JSON.parse(readFileSync(process.env.EDIT_PLAN ?? '', 'utf8'))
      for (const edit of plan) does(params.sessionId, root, edit)
      send({ id, result: { stopReason: 'end_turn' } })
    } else send({ id, result: {} })
  }
}
