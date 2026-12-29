// One launch of Gui, as far as what it keeps of projects goes (tests/renamed-project.test.ts).
// project-launch.ts <Gui's data> <steps as JSON> [stop | full, and at which write of Gui's; held:
// its settings can't be written; same: every folder says it's the same one; or silent: the disk
// a project was on doesn't answer]
import { mock } from 'bun:test'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

export type Step =
  /** Opens it as a tab does, and says how it found it; `stay` leaves the tab open, or closing. */
  | { open: string; say?: string; stay?: 'open' | 'closing' }
  | { auto: string; on: boolean }
  | { settings: string }
  | { trust: string }
export interface Opened {
  renamedFrom: string | null
  chat: string | null
  archived: number
  auto: boolean
  trusted: boolean
  guides: number
  start: string | null
  installed: string | null
  app: string | null
  undo: boolean
  clips: string
  recent: string[]
}

const [userData, steps, how, at] = process.argv.slice(2)
const real = { ...(await import('../../src/main/atomic-file')) }
let writes = 0
/** Gui is killed as it's about to make this write, or the disk is full from this one on. */
function writing(file: string) {
  writes++
  if (how === 'held' && basename(file) === 'prefs.json') throw new Error('EBUSY')
  if (how === 'stop' && writes === Number(at)) process.exit(9)
  if (how === 'full' && writes >= Number(at))
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
}
mock.module('../../src/main/atomic-file', () => ({
  ...real,
  writeTemp: async (...args: Parameters<typeof real.writeTemp>) => {
    writing(args[0])
    return real.writeTemp(...args)
  },
  writeFileAtomic: async (...args: Parameters<typeof real.writeFileAtomic>) => {
    writing(args[0])
    return real.writeFileAtomic(...args)
  },
  writeFileAtomicSync: (...args: Parameters<typeof real.writeFileAtomicSync>) => {
    writing(args[0])
    return real.writeFileAtomicSync(...args)
  },
}))
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: { ...ELECTRON_EXPORTS.app, getPath: () => userData, addRecentDocument() {} },
}))
const filed = { ...(await import('../../src/main/filed-under')) }
if (how === 'same')
  mock.module('../../src/main/filed-under', () => ({ ...filed, folderId: async () => '1:1' }))
if (how === 'silent') {
  const lookup = { ...(await import('../../src/main/folder-lookup')) }
  mock.module('../../src/main/folder-lookup', () => ({
    ...lookup,
    lookAtFolder: async () => 'silent',
  }))
}
if (how) console.error = () => {}

const { followProject } = await import('../../src/main/renamed-project')
const history = await import('../../src/main/history')
const { Checkpoints } = await import('../../src/main/checkpoints')
const { recordingProjectKey } = await import('../../src/main/recordings')
const { isAutoApprove, setAutoApprove } = await import('../../src/main/auto-approve')
const { flushPrefsSync, getPrefs, setPrefs } = await import('../../src/main/prefs')
const { isTrusted, trust } = await import('../../src/main/trust')
const { getStartCommand, saveStartCommand } = await import('../../src/main/start-commands')
const { installedStamps, recordInstall } = await import('../../src/main/install-state')
const { retireProject } = await import('../../src/main/project-handoff')
const { addRecent } = await import('../../src/main/recent')

async function open(root: string, say?: string, stay?: 'open' | 'closing'): Promise<Opened> {
  const renamedFrom = await followProject(root)
  const file = await history.claimHistoryFile(root)
  const saved = await history.loadHistory(file)
  const checkpoints = new Checkpoints(root, join(userData, 'checkpoints'))
  const first = saved?.checkpoints['turn-1']?.before
  const clips = join(userData, 'recordings', recordingProjectKey(root), 'clip')
  const recent = await addRecent({ root, name: basename(root) }, renamedFrom).catch(() => [])
  const found: Opened = {
    renamedFrom,
    chat: saved?.turns[0]?.prompt ?? null,
    archived: (await history.listArchived(root)).length,
    auto: isAutoApprove(root),
    trusted: await isTrusted(root),
    guides: getPrefs().guides[root]?.length ?? 0,
    start: ((await getStartCommand(root)) as { command?: string } | null)?.command ?? null,
    installed: (await installedStamps(root))[''] ?? null,
    app: getPrefs().apps[root] ?? null,
    undo: !!first && (await checkpoints.hasCommits([first])),
    clips: existsSync(clips) ? readFileSync(clips, 'utf8') : '',
    recent: recent.map((project) => project.root),
  }
  if (say) {
    const before = await checkpoints.snapshot('before')
    const chat = {
      version: 1,
      createdAt: 1,
      agentId: 'claude',
      sessionId: null,
      redo: null,
      checkpoints: { 'turn-1': { before, after: before } },
    } as const
    const turn = { id: 'turn-1', index: 0, prompt: say, context: [], items: [], status: 'done' }
    const turns = [
      { ...turn, error: null, reverted: false, startedAt: 1, endedAt: 2, changes: null } as const,
    ]
    const id = (n: number) => `01234567-0123-0123-0123-${String(n).padStart(12, '0')}`
    await history.archiveChat(root, { ...chat, id: id(1), turns: [...turns] } as never)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify({ ...chat, id: id(2), turns }))
    await mkdir(dirname(clips), { recursive: true })
    writeFileSync(clips, say)
  }
  if (!stay) history.releaseHistoryFile(file)
  if (stay === 'closing')
    void retireProject(
      root,
      new Promise((done) => setTimeout(done, 200)).then(() => history.releaseHistoryFile(file)),
    )
  return found
}

const results: (Opened | null)[] = []
for (const step of JSON.parse(steps) as Step[]) {
  if ('open' in step) results.push(await open(step.open, step.say, step.stay))
  else if ('auto' in step) setAutoApprove(step.auto, step.on)
  else if ('trust' in step) await trust(step.trust)
  else {
    const root = step.settings
    setPrefs({ apps: { ...getPrefs().apps, [root]: 'apps/web' } })
    setPrefs({ guides: { ...getPrefs().guides, [root]: [{ axis: 'x', at: 10 }] } })
    await saveStartCommand(root, { command: `start ${basename(root)}`, dir: null, url: null })
    await recordInstall(root, '', `packages of ${basename(root)}`)
    await trust(root)
  }
}
flushPrefsSync()
const files = readdirSync(userData, { recursive: true }).filter((f) => !String(f).includes('.git'))
console.log(JSON.stringify({ results, writes, files: files.length }))
process.exit(0)
