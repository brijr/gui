import { opendir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { IS_MAC, IS_WINDOWS } from '../shared/platform'
import type { ProjectInfo } from '../shared/types'
import { developerTools } from './developer-tools'
import { findExecutable } from './executables'
import { exists, readProjectFile, realRelative } from './project'
import { getShellEnv } from './shell-env'
import { wslFolder } from './wsl'

/** A folder with more in it than this isn't one app, and a disk slower than this isn't waited on. */
const MAX_ENTRIES = 1000
const MAX_MS = 1000

/**
 * The one command that starts an app that isn't JavaScript, for the user to look at and press;
 * null with none Gui is sure of, or several. It's always one of the lines below, word for word:
 * the project's files only choose between them, and nothing written in them, nor any name of
 * the project's own, gets into it. Its files are read, so only once it's trusted.
 */
export async function startOffer(project: ProjectInfo): Promise<string | null> {
  const { root } = project
  // With a package.json there's JavaScript to it too, and with a page Gui shows that.
  if (!project.noPackageJson || project.devCommand || project.staticSite || project.custom)
    return null
  if (wslFolder(root)) return null
  const done = new AbortController()
  const late = sleep(MAX_MS, null, { signal: done.signal }).catch(() => null)
  try {
    return await Promise.race([find(root), late])
  } catch {
    return null
  } finally {
    done.abort()
  }
}

async function find(root: string) {
  if ((await realRelative(root, homedir())) !== null) return null
  const names = await namesIn(root)
  const has = (...some: string[]) => some.some((name) => names.has(name))
  const text = (file: string) => (has(file) ? readProjectFile(join(root, file)) : '')
  const found = await pythonStarts(root, has, text)
  // Ruby's on Windows are left out: its packages need building there, and weren't seen to run.
  const ruby = !IS_WINDOWS
  // In containers, with what it needs beside it: started here, it would miss that.
  if (!has(...COMPOSE)) {
    if (has('artisan') && (await text('composer.json')).includes('"laravel/framework"'))
      found.push('php artisan serve')
    // With a Procfile.dev its styles are built by a second program, and bin/dev installs one.
    if (ruby && has('config.ru') && !has('Procfile.dev') && (await exists(join(root, 'bin/rails'))))
      found.push('ruby bin/rails server')
    const projects = [...names].filter((name) => name.endsWith('.csproj'))
    if (projects[0] && (await text(projects[0])).includes('Sdk="Microsoft.NET.Sdk.Web"'))
      found.push(...projects.map(() => 'dotnet watch --non-interactive'))
  }
  if (ruby && has('_config.yml') && /\b(?:jekyll|github-pages)\b/.test(await text('Gemfile')))
    found.push('bundle exec jekyll serve')
  // A theme has no site of its own, only an example of one.
  if (has('hugo.toml', 'hugo.yaml', 'hugo.json') && !has('theme.toml')) found.push('hugo server')
  return found.length === 1 ? (found[0] ?? null) : null
}

/** The files right in `root`, and its folders and links; throws with too many. */
async function namesIn(root: string) {
  const names = new Set<string>()
  for await (const entry of await opendir(root)) {
    if (names.size === MAX_ENTRIES) throw new Error('too many files to look at')
    names.add(entry.name)
  }
  return names
}

const COMPOSE = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']
/** Its packages are where only another tool knows, which may install them when it's run */
const MANAGED = ['uv.lock', 'poetry.lock', 'pdm.lock', 'Pipfile', 'environment.yml', 'pixi.toml']
const ENVIRONMENTS = ['.venv', 'venv', 'env']

type Has = (...names: string[]) => boolean

async function pythonStarts(root: string, has: Has, text: (file: string) => unknown) {
  const starts: string[] = []
  if (/\bdjango\b/.test(String(await text('manage.py')))) starts.push('manage.py runserver')
  for (const file of ['app.py', 'main.py', 'streamlit_app.py']) {
    starts.push(...pythonApps(file, String(await text(file))))
  }
  const python = starts.length > 0 && (await pythonFor(root, has))
  return python ? starts.map((start) => `${python} ${start}`) : []
}

/** What starts the web app in a Python file at the root; several when it's more than one kind. */
export function pythonApps(file: string, code: string): string[] {
  const found: string[] = []
  const module = file.slice(0, -'.py'.length)
  /** What it does when it's run itself */
  const own = code.split(/^if __name__\b.*$/m)[1]?.trim() ?? ''
  const uses = (name: string) => new RegExp(`^(?:import|from) ${name}\\b`, 'm').test(code)
  if (uses('flask') && /^app(?:lication)?[ \t]*=[ \t]*(?:flask\.)?Flask\(/m.test(code)) {
    // Flask's own port is taken on a Mac (AirPlay), so where the file names none it gets another.
    const plain = /^app(?:lication)?\.run\([^()]*\)$/.test(own) && !/\bport\b/.test(own)
    const itself = own.includes('.run(') && !plain
    found.push(itself ? file : `-m flask --app ${module} run --debug --port 5050`)
  }
  if (uses('fastapi') && /^app[ \t]*=[ \t]*(?:fastapi\.)?FastAPI\(/m.test(code))
    found.push(own.includes('uvicorn.run(') ? file : `-m uvicorn ${module}:app --reload`)
  // Without `headless` its first start asks for an email address, and opens a browser.
  if (uses('streamlit')) found.push(`-m streamlit run ${file} --server.headless true`)
  // `share=True` puts the app on the internet.
  if (uses('gradio') && code.includes('.launch(') && !/\bshare\s*=\s*True\b/.test(code))
    found.push(file)
  return found
}

/** The Python that has the project's packages; null when that isn't sure, or there's none. */
async function pythonFor(root: string, has: Has): Promise<string | null> {
  const own: string[] = []
  for (const dir of ENVIRONMENTS) {
    if (has(dir) && (await exists(join(root, dir, 'pyvenv.cfg')))) own.push(dir)
  }
  if (own[1]) return null
  if (own[0]) {
    // Made on another system, or for a Python that's gone, it isn't there.
    const path = IS_WINDOWS ? [own[0], 'Scripts', 'python.exe'] : [own[0], 'bin', 'python']
    return (await exists(join(root, ...path))) ? path.join(IS_WINDOWS ? '\\' : '/') : null
  }
  if (has(...MANAGED, ...COMPOSE)) return null
  const { PATH } = await getShellEnv()
  for (const name of IS_WINDOWS ? ['python', 'py'] : ['python3', 'python']) {
    const program = await findExecutable(name, PATH)
    if (!program) continue
    // Without Apple's developer tools this one only asks to install them.
    if (IS_MAC && program.startsWith('/usr/bin/') && !(await developerTools.gitAvailable()))
      continue
    return name
  }
  return null
}
