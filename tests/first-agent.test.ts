import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = (...args: string[]) =>
  promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'first-agent.ts'),
    ...args,
  ])

// Someone with only Google's agent was offered Claude Code on their first start, and nobody was
// asked which agent they use. Whoever used Gui before mustn't be, nor find another agent picked.
const cases: string[] = JSON.parse((await run()).stdout)

test('there are cases', () => expect(cases.length).toBeGreaterThan(5))

for (const name of cases) {
  test(`first start: ${name}`, async () => {
    const { stdout, stderr } = await run(name)
    expect([stdout, stderr]).toEqual(['passed\n', ''])
  }, 10_000)
}
