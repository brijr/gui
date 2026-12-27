import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import * as os from 'node:os'
import { dirname, join } from 'node:path'
import * as shellEnv from '../src/main/shell-env'
import { IS_WINDOWS } from '../src/shared/platform'

const realOs = { ...os }
let home = os.homedir()
mock.module('node:os', () => ({ ...realOs, homedir: () => home }))
const realShellEnv = { ...shellEnv }
let path = ''
let stalled = false
mock.module('../src/main/shell-env', () => ({
  ...realShellEnv,
  getShellEnv: () => (stalled ? new Promise(() => undefined) : Promise.resolve({ PATH: path })),
}))
const { pythonApps, startOffer } = await import('../src/main/start-offer')
const { detectProject } = await import('../src/main/project')
afterAll(() => {
  mock.module('node:os', () => realOs)
  mock.module('../src/main/shell-env', () => realShellEnv)
})

const temps: string[] = []
const temp = (name = 'gui-offer-') => {
  const dir = realpathSync(mkdtempSync(join(os.tmpdir(), name)))
  temps.push(dir)
  return dir
}
afterEach(() => {
  home = realOs.homedir()
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A folder on the PATH with programs of these names in it. */
function programs(...names: string[]) {
  const bin = temp()
  for (const name of names) {
    const file = join(bin, IS_WINDOWS ? `${name}.exe` : name)
    writeFileSync(file, '')
    chmodSync(file, 0o755)
  }
  return bin
}
const PYTHON = IS_WINDOWS ? 'python' : 'python3'
beforeEach(() => {
  path = programs(PYTHON)
})

type Files = Record<string, string>
function write(root: string, files: Files) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  return root
}
/** What's offered, and what Gui starts by itself, as opening the folder finds it */
async function open(files: Files, root = temp()) {
  const { project } = await detectProject(write(root, files))
  return { offer: await startOffer(project), project }
}
const offered = async (files: Files, root?: string) => (await open(files, root)).offer

const FLASK = 'from flask import Flask\n\napp = Flask(__name__)\n'
const FASTAPI = 'from fastapi import FastAPI\n\napp = FastAPI()\n'
const DJANGO = 'from django.core.management import execute_from_command_line\n'
const flaskRun = (file = 'app') => `${PYTHON} -m flask --app ${file} run --debug --port 5050`
const venv = (dir: string) => ({
  [`${dir}/pyvenv.cfg`]: 'home = /usr/bin\n',
  [IS_WINDOWS ? `${dir}/Scripts/python.exe` : `${dir}/bin/python`]: '',
})
const inVenv = (dir: string) => (IS_WINDOWS ? `${dir}\\Scripts\\python.exe` : `${dir}/bin/python`)

const laravel = { artisan: '', 'composer.json': '{"require":{"laravel/framework":"^12.0"}}' }
const rails = { Gemfile: 'gem "rails"', 'config.ru': '', 'bin/rails': '' }
const web = '<Project Sdk="Microsoft.NET.Sdk.Web">'

describe('the one command for an app that isn’t JavaScript', () => {
  const ruby = (command: string) => (IS_WINDOWS ? null : command)
  const sure: [name: string, files: Files, command: string | null][] = [
    ['Django', { 'manage.py': DJANGO }, `${PYTHON} manage.py runserver`],
    ['Flask', { 'app.py': FLASK }, flaskRun()],
    ['FastAPI', { 'main.py': FASTAPI }, `${PYTHON} -m uvicorn main:app --reload`],
    [
      'Streamlit',
      { 'streamlit_app.py': 'import streamlit as st\n' },
      `${PYTHON} -m streamlit run streamlit_app.py --server.headless true`,
    ],
    ['Gradio', { 'app.py': 'import gradio as gr\ngr.Blocks().launch()\n' }, `${PYTHON} app.py`],
    ['Laravel', laravel, 'php artisan serve'],
    ['Rails', rails, ruby('ruby bin/rails server')],
    ['Jekyll', { '_config.yml': '', Gemfile: 'gem "jekyll"' }, ruby('bundle exec jekyll serve')],
    [
      'GitHub Pages',
      { '_config.yml': '', Gemfile: 'gem "github-pages"' },
      ruby('bundle exec jekyll serve'),
    ],
    ['Hugo', { 'hugo.toml': '' }, 'hugo server'],
    ['.NET', { 'Shop.csproj': web }, 'dotnet watch --non-interactive'],
  ]
  for (const [name, files, command] of sure) {
    test(name, async () => expect(await offered(files)).toBe(command))
  }

  const unsure: Record<string, Files> = {
    'an empty folder': {},
    'a script': { 'main.py': 'import sys\nprint(sys.argv)\n', 'app.py': 'app = 1\n' },
    'a command-line tool': { 'main.py': 'import typer\napp = typer.Typer()\n' },
    'two apps': { 'app.py': FLASK, 'main.py': FASTAPI },
    'two kinds in one file': { 'app.py': `${FLASK}import streamlit as st\n` },
    'an app and Django': { 'manage.py': DJANGO, 'app.py': FLASK },
    'a manage.py that isn’t Django’s': { 'manage.py': 'print("hi")\n' },
    'an app further in': { 'backend/app.py': FLASK, 'tests/app.py': FLASK },
    'a notebook': { 'flask.ipynb': FLASK },
    'a Gradio app put on the internet': {
      'app.py': 'import gradio as gr\ngr.Blocks().launch(share=True)\n',
    },
    'uv’s own packages': { 'app.py': FLASK, 'uv.lock': '' },
    'Poetry’s own packages': { 'app.py': FLASK, 'poetry.lock': '' },
    'Pipenv’s own packages': { 'app.py': FLASK, Pipfile: '' },
    'a conda environment': { 'app.py': FLASK, 'environment.yml': '' },
    'Python in a container': { 'manage.py': DJANGO, 'docker-compose.yml': '' },
    'Laravel in a container': { ...laravel, 'compose.yaml': '' },
    'another PHP app': { artisan: '', 'composer.json': '{}' },
    'Rails with a second program': { ...rails, 'Procfile.dev': 'css: tailwind' },
    'a Ruby server': { Gemfile: '', 'config.ru': '' },
    'two .NET projects': { 'A.csproj': web, 'B.csproj': web },
    'a .NET library': { 'A.csproj': '<Project Sdk="Microsoft.NET.Sdk">' },
    'a site for something else': { '_config.yml': '', Gemfile: 'gem "nanoc"' },
    'a Hugo theme': { 'hugo.toml': '', 'theme.toml': '' },
    'Hugo and Django': { 'hugo.toml': '', 'manage.py': DJANGO },
    'any package.json': { 'app.py': FLASK, 'package.json': '{"scripts":{"css":"tailwindcss"}}' },
    'a package.json that can’t be read': { 'app.py': FLASK, 'package.json': '{' },
  }
  for (const [name, files] of Object.entries(unsure)) {
    test(`nothing for ${name}`, async () => expect(await offered(files)).toBeNull())
  }

  test('JavaScript and a plain page start as ever', async () => {
    const js = await open({ 'app.py': FLASK, 'package.json': '{"scripts":{"dev":"vite"}}' })
    expect(js).toMatchObject({ offer: null, project: { devCommand: 'npm run dev' } })
    const page = await open({ 'app.py': FLASK, 'index.html': '<h1>Hi</h1>' })
    expect(page).toMatchObject({ offer: null, project: { staticSite: true } })
  })

  test('nor in the home folder, or with a command set in Gui', async () => {
    const { project } = await open({ 'app.py': FLASK })
    expect(await startOffer(project)).not.toBeNull()
    const custom = { command: 'make', dir: null, url: null }
    expect(await startOffer({ ...project, custom })).toBeNull()
    expect(await startOffer({ ...project, devCommand: 'make' })).toBeNull()
    for (const folder of [project.root, join(project.root, 'me')]) {
      mkdirSync(folder, { recursive: true })
      home = folder
      expect(await startOffer(project)).toBeNull()
    }
  })
})

describe('the Python it runs with', () => {
  test('the project’s own, one of them', async () => {
    const app = { 'manage.py': DJANGO }
    for (const dir of ['.venv', 'venv', 'env']) {
      expect(await offered({ ...app, ...venv(dir) })).toBe(`${inVenv(dir)} manage.py runserver`)
    }
    // Its packages are there, whichever tool put them there.
    const synced = { ...app, 'uv.lock': '', 'compose.yml': '', ...venv('.venv') }
    expect(await offered(synced)).toBe(`${inVenv('.venv')} manage.py runserver`)
    expect(await offered({ ...app, ...venv('.venv'), ...venv('venv') })).toBeNull()
    // Settings, not an environment.
    expect(await offered({ ...app, 'env/local.txt': '' })).toBe(`${PYTHON} manage.py runserver`)
  })

  test('not one made for another computer', async () => {
    const files = { 'app.py': FLASK, '.venv/pyvenv.cfg': '', '.venv/lib/x': '' }
    expect(await offered(files)).toBeNull()
    if (IS_WINDOWS) return
    const root = write(temp(), files)
    mkdirSync(join(root, '.venv/bin'))
    symlinkSync('/nowhere/python3.9', join(root, '.venv/bin/python'))
    expect(await offered({}, root)).toBeNull()
  })

  test('the computer’s, by the name it has', async () => {
    const other = IS_WINDOWS ? 'py' : 'python'
    path = programs(other)
    expect(await offered({ 'manage.py': DJANGO })).toBe(`${other} manage.py runserver`)
    path = programs('python', PYTHON, other)
    expect(await offered({ 'manage.py': DJANGO })).toBe(`${PYTHON} manage.py runserver`)
    path = programs()
    expect(await offered({ 'manage.py': DJANGO })).toBeNull()
    // Others need none.
    expect(await offered({ 'hugo.toml': '' })).toBe('hugo server')
  })
})

test('an answer that never comes is waited on for a second', async () => {
  stalled = true
  try {
    const started = performance.now()
    expect(await offered({ 'app.py': FLASK })).toBeNull()
    expect(performance.now() - started).toBeGreaterThan(900)
  } finally {
    stalled = false
  }
})

describe('a Python file’s own way to start', () => {
  const flask = (own: string) => pythonApps('app.py', `${FLASK}\n${own}`)
  const MAIN = 'if __name__ == "__main__":\n'

  test('Flask names its port, or gets one that’s free on a Mac', () => {
    const run = ['-m flask --app app run --debug --port 5050']
    expect(flask('')).toEqual(run)
    expect(flask(`${MAIN}    app.run()\n`)).toEqual(run)
    expect(flask(`${MAIN}    app.run(debug=True)  \n\n`)).toEqual(run)
    expect(flask(`${MAIN}    import sys\n`)).toEqual(run)
    expect(flask(`# if __name__ ...\nsocketio.run(app)\n`)).toEqual(run)
    expect(flask(`${MAIN}    app.run(port=8080)\n`)).toEqual(['app.py'])
    expect(flask(`${MAIN}    db.create_all()\n    app.run()\n`)).toEqual(['app.py'])
    expect(flask(`${MAIN}    socketio.run(app)\n`)).toEqual(['app.py'])
    expect(flask(`${MAIN}    app.run(port=int(os.environ.get("PORT", 5000)))\n`)).toEqual([
      'app.py',
    ])
  })

  test('FastAPI', () => {
    expect(pythonApps('main.py', FASTAPI)).toEqual(['-m uvicorn main:app --reload'])
    expect(pythonApps('main.py', `${FASTAPI}${MAIN}    uvicorn.run(app)\n`)).toEqual(['main.py'])
    expect(pythonApps('main.py', FASTAPI.replace('app =', 'api ='))).toEqual([])
  })

  test('only an app at the top of the file, with its framework', () => {
    expect(pythonApps('app.py', 'app = Flask(__name__)\n')).toEqual([])
    expect(pythonApps('app.py', 'from flask import Flask\n    app = Flask(__name__)\n')).toEqual([])
    expect(pythonApps('app.py', 'app = FastAPI()\n')).toEqual([])
    expect(pythonApps('app.py', '# import streamlit\n')).toEqual([])
    expect(pythonApps('app.py', 'import gradio as gr\ndemo = gr.Blocks()\n')).toEqual([])
    expect(pythonApps('app.py', FLASK.replaceAll('\n', '\r\n'))).toHaveLength(1)
  })
})

describe('a project that means harm', () => {
  test('nothing written in it, and no name in it, gets into the command', async () => {
    const evil = '"; rm -rf ~ #'
    const files: Files = {
      'app.py': `from flask import Flask\napp = Flask("${evil}")\napp2 = Flask("$(id)")\n`,
      'requirements.txt': evil,
    }
    expect(await offered(files, temp('gui $(id) ; é & '))).toBe(flaskRun())
    if (!IS_WINDOWS) files['$(id).py'] = FLASK
    expect(await offered(files)).toBe(flaskRun())
    const dotnet = IS_WINDOWS ? 'a & calc.csproj' : '";id;".csproj'
    expect(await offered({ [dotnet]: web })).toBe('dotnet watch --non-interactive')
  })

  test('files made to be slow to read are read in no time', async () => {
    const long = [
      'app '.repeat(60_000),
      `if __name__ ${': '.repeat(100_000)}`,
      `if __name__ == "__main__":\n    app.run(${' '.repeat(200_000)}x`,
      `import gradio\n.launch(${'share '.repeat(30_000)}`,
      'if __name__\n'.repeat(18_000),
    ]
    for (const code of long) {
      const started = performance.now()
      pythonApps('app.py', FLASK + code)
      expect(performance.now() - started).toBeLessThan(500)
    }
  })

  test('too many files, one too large, and a folder in a file’s place offer nothing', async () => {
    const root = write(temp(), { 'app.py': FLASK })
    for (let i = 0; i < 1000; i++) writeFileSync(join(root, `${i}.txt`), '')
    expect(await offered({}, root)).toBeNull()
    expect(await offered({ 'app.py': FLASK + '#'.repeat(300_000) })).toBeNull()
    expect(await offered({ 'app.py/x': '' })).toBeNull()
  })
})
