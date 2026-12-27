/**
 * Whether what Gui ships still has its security fixes: the packages in the app, the browser
 * inside it (Electron), and the Node.js it sets up for people who have none. All three went weeks
 * without one before, and nothing in a pull request can show it, because it's the world that
 * changes. CI runs this every night (.github/workflows/ci.yml): bun scripts/check-security.ts
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import semver from 'semver'

/** How long a new Electron may wait. Its fixes are Chromium's, which come about every week. */
const ELECTRON_DAYS = 21
/**
 * Known problems that can't reach anyone using Gui, each with its reason; the copy Gui's own code
 * uses is never excused. electron-updater pins this semver, and gives it only version numbers from
 * Gui's own update feed.
 */
const HARMLESS = ['GHSA-rfgr-cjwv-66j6']

const problems: string[] = []
const json = async (url: string) => {
  const answer = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!answer.ok) throw new Error(`${url} answered ${answer.status}`)
  return answer.json()
}
const parts = (version: string) => version.split('.').map(Number)
const newer = (a: string, b: string) => {
  const [x, y] = [parts(a), parts(b)]
  const at = x.findIndex((part, i) => part !== y[i])
  return at >= 0 && (x[at] ?? 0) > (y[at] ?? 0)
}
const major = (version: string) => version.split('.')[0]

const audit = spawnSync('bun', ['audit', '--prod', '--json'], {
  encoding: 'utf8',
  timeout: 120_000,
})
const found = JSON.parse(audit.stdout) as Record<
  string,
  { url: string; title: string; vulnerable_versions: string }[]
>
const manifest = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const { dependencies } = manifest('package.json')
for (const [name, advisories] of Object.entries(found)) {
  const own = name in dependencies && manifest(`node_modules/${name}/package.json`).version
  for (const { url, title, vulnerable_versions } of advisories) {
    const excused = HARMLESS.some((id) => url.endsWith(id))
    if (excused && !(own && semver.satisfies(own, vulnerable_versions))) continue
    problems.push(`${name} ${vulnerable_versions}, which Gui ships: ${title} (${url})`)
  }
}

const electron = manifest('node_modules/electron/package.json').version
const { time } = (await json('https://registry.npmjs.org/electron')) as {
  time: Record<string, string>
}
const waited = Object.entries(time).filter(
  ([version, at]) =>
    /^\d+\.\d+\.\d+$/.test(version) &&
    major(version) === major(electron) &&
    newer(version, electron) &&
    Date.now() - Date.parse(at) > ELECTRON_DAYS * 86_400_000,
)
if (waited.length)
  problems.push(
    `Electron is ${electron}. ${waited.at(-1)?.[0]} has been out for more than ${ELECTRON_DAYS} days.`,
  )

const node = /version: '([\d.]+)'/.exec(readFileSync('src/main/node-paths.ts', 'utf8'))?.[1]
if (!node) throw new Error('src/main/node-paths.ts no longer says which Node.js Gui sets up')
const releases = (await json('https://nodejs.org/dist/index.json')) as {
  version: string
  security: boolean
}[]
const fixed = releases.find(
  ({ version, security }) =>
    security && major(version.slice(1)) === major(node) && newer(version.slice(1), node),
)
if (fixed)
  problems.push(`Gui sets up Node.js ${node}. ${fixed.version} has security fixes it lacks.`)

if (problems.length) {
  console.error(problems.join('\n\n'))
  process.exit(1)
}
console.log(`No known security fix is missing: Electron ${electron}, Node.js ${node}.`)
