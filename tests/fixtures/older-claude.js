// A Claude Code from before 2.1.326, as far as its start goes: it knows its settings and its tools'
// servers only from its command line, and gives up on an option it doesn't know. Notes in OLDER_LOG
// how it was started and what it was told first.
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const unknown = args.find((arg) => arg.startsWith('--initialize-fields'))
if (unknown) {
  console.error(`error: unknown option '${unknown}'`)
  process.exit(1)
}
createInterface({ input: process.stdin }).once('line', (line) => {
  writeFileSync(process.env.OLDER_LOG ?? '', JSON.stringify({ args, first: JSON.parse(line) }))
  process.exit(1)
})
