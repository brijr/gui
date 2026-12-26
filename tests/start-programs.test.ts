import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { modulesFolders, startPrograms, steps } from '../src/main/start-programs'
import { projectInfo } from './project-info'

const made: string[] = []
afterAll(() => Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true }))))

/** The programs that starting a project with these scripts leads to, as "folder: program" */
async function programs(
  scripts: Record<string, string>,
  { inside = {}, appDir = null }: { inside?: Record<string, object>; appDir?: string | null } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'gui-start-programs-'))
  made.push(root)
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts }))
  for (const [dir, own] of Object.entries(inside)) {
    await mkdir(join(root, dir), { recursive: true })
    await writeFile(join(root, dir, 'package.json'), JSON.stringify({ scripts: own }))
  }
  const own = appDir ? (inside[appDir] as Record<string, string>) : scripts
  const found = await startPrograms(
    projectInfo({ root, appDir, devScript: own?.dev ?? null, devCommand: 'npm run dev' }),
  )
  return found.map(({ dir, bin }) => (dir ? `${dir}: ${bin}` : bin))
}

describe('the programs a start command leads to', () => {
  test('the script’s own, past flags, variables and wrappers', async () => {
    expect(await programs({ dev: 'vite' })).toEqual(['vite'])
    expect(await programs({ dev: 'next dev --turbopack -p 3001' })).toEqual(['next'])
    expect(await programs({ dev: 'PORT=3001 NODE_ENV="a b" next dev' })).toEqual(['next'])
    expect(await programs({ dev: 'cross-env PORT=3001 next dev' })).toEqual(['cross-env', 'next'])
    expect(await programs({ dev: './node_modules/.bin/astro dev' })).toEqual(['astro'])
    expect(await programs({ dev: 'npx vite' })).toEqual(['vite'])
    expect(await programs({ dev: 'bunx --bun vite' })).toEqual(['vite'])
  })

  test('through the scripts it runs', async () => {
    expect(
      await programs({ dev: 'npm run build && npm start', build: 'tsc', start: 'vite' }),
    ).toEqual(['tsc', 'vite'])
    expect(
      await programs({ dev: 'run-p dev:*', 'dev:web': 'vite', 'dev:css': 'tailwindcss' }),
    ).toEqual(['run-p', 'vite', 'tailwindcss'])
    expect(
      await programs({
        dev: 'concurrently -k "npm:web" "pnpm run api"',
        web: 'vite',
        api: 'tsx watch api.ts',
      }),
    ).toEqual(['concurrently', 'vite', 'tsx'])
    expect(await programs({ dev: 'pnpm vite' })).toEqual(['vite'])
    expect(await programs({ dev: 'yarn web', web: 'next dev' })).toEqual(['next'])
  })

  test('into the folder it runs them in', async () => {
    const inside = { client: { dev: 'vite', start: 'vite' } }
    for (const dev of [
      'cd client && npm run dev',
      'cd ./client/ && npm start',
      'npm run dev --prefix client',
      'npm --prefix client run dev',
      'npm --prefix=./client run dev',
      'pnpm -C client dev',
      'yarn --cwd client dev',
      'bun run --cwd client dev',
    ]) {
      expect(await programs({ dev }, { inside })).toEqual(['client: vite'])
    }
    expect(
      await programs({ dev: '(cd client && npm run dev) & node server.js' }, { inside }),
    ).toEqual(['client: vite', 'node'])
    expect(
      await programs({}, { inside: { 'apps/web': { dev: 'next dev' } }, appDir: 'apps/web' }),
    ).toEqual(['apps/web: next'])
  })

  test('never out of the project, nor where only a shell would know', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gui-start-programs-'))
    made.push(root)
    await symlink(tmpdir(), join(root, 'out'))
    for (const to of ['..', '../..', '/tmp', 'C:\\Windows', '~/other', '$HOME', 'out', 'missing']) {
      const project = projectInfo({ root, devScript: `cd ${to} && vite` })
      expect(await startPrograms(project)).toEqual([])
    }
  })

  test('a monorepo runner’s tasks and a workspace’s name are left out', async () => {
    expect(await programs({ dev: 'turbo run dev' })).toEqual(['turbo'])
    expect(await programs({ dev: 'pnpm --filter web dev' })).toEqual([])
    expect(await programs({ dev: 'npm run dev -w web' })).toEqual([])
    expect(await programs({ dev: 'yarn workspace web dev' })).toEqual([])
  })

  test('scripts that run each other, or go on and on, end', async () => {
    expect(await programs({ dev: 'npm run a', a: 'npm run b && vite', b: 'npm run dev' })).toEqual([
      'vite',
    ])
    const long: Record<string, string> = { dev: 'npm run s0' }
    for (let i = 0; i < 500; i++) long[`s${i}`] = `p${i} && npm run s${i + 1} && npm run s${i + 2}`
    const began = performance.now()
    expect((await programs(long)).length).toBeLessThanOrEqual(20)
    expect(await programs({ dev: 'a '.repeat(50_000) })).toEqual([])
    expect(await programs({ dev: `concurrently ${'"npm:*" '.repeat(400)}` })).toEqual([
      'concurrently',
    ])
    expect(performance.now() - began).toBeLessThan(2000)
  })

  test('a start command set in Gui is followed; one that connects to a server isn’t', async () => {
    const custom = { command: 'npx astro dev', dir: null, url: null }
    expect(await startPrograms(projectInfo({ root: '/x', custom }))).toEqual([
      { dir: '', bin: 'astro' },
    ])
  })
})

test('splits a script into its commands', () => {
  expect(steps(`a -b 'c d' && FOO=1 e || f; (g & h)`)).toEqual([
    ['a', '-b', 'c d'],
    ['e'],
    '(',
    ['g'],
    ['h'],
    ')',
  ])
})

test('looks for packages in every folder up', () => {
  expect(modulesFolders('/a/b').slice(0, 2)).toEqual([
    join('/a/b', 'node_modules'),
    join('/a', 'node_modules'),
  ])
  expect(modulesFolders(`/${'a/'.repeat(500)}`).length).toBeLessThanOrEqual(40)
})
