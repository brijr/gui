import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isOtherLanguage } from '../src/main/other-language'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function project(...files: string[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gui-other-language-')))
  roots.push(root)
  for (const file of files) {
    const folder = file.endsWith('/')
    mkdirSync(folder ? join(root, file) : dirname(join(root, file)), { recursive: true })
    if (!folder) writeFileSync(join(root, file), '')
  }
  return root
}

describe('a project in another language', () => {
  const others: Record<string, string[]> = {
    Flask: ['app.py', 'requirements.txt', 'templates/index.html', 'static/app.js'],
    Django: ['manage.py', 'site/settings.py', 'static/admin/js/core.js', '.git/HEAD'],
    'Python in a folder': ['README.md', 'backend/main.py'],
    Laravel: ['artisan', 'composer.json', 'public/index.php', 'vendor/a/package.json'],
    Rails: ['Gemfile', 'config.ru', 'app/javascript/application.js'],
    'Spring Boot': ['pom.xml', 'src/main/java/com/example/demo/App.java'],
    '.NET': ['shop.csproj', 'Program.cs', 'wwwroot/js/site.js'],
    Go: ['go.mod', 'main.go'],
    Deno: ['deno.json', 'main.ts'],
    'an environment of its own': [
      'app.py',
      '.venv/lib/python3.13/site-packages/notebook/package.json',
      '.tools/package.json',
      'myenv/pyvenv.cfg',
      ...['bin', 'etc', 'include', 'lib', 'share'].map((dir) => `myenv/${dir}/a/package.json`),
      'conda/conda-meta/history',
      'conda/share/package.json',
    ],
  }
  for (const [name, files] of Object.entries(others)) {
    test(`${name} has nothing for Node.js`, async () => {
      expect(await isOtherLanguage(project(...files))).toBe(true)
    })
  }

  const needing: Record<string, string[]> = {
    'an empty folder': [],
    'only notes and pictures': ['README.md', 'logo.png', '.claude/settings.json'],
    'a package.json in a folder': ['backend/main.py', 'frontend/package.json'],
    'a package.json deep down': ['app.py', 'src/web/apps/site/package.json'],
    'a workspace': ['manage.py', 'pnpm-workspace.yaml', 'apps/web/'],
    'a lockfile': ['app.py', 'yarn.lock'],
    'a version of Node.js': ['app.py', '.nvmrc'],
    'its packages': ['app.py', 'node_modules/'],
    'a program at the root': ['tool.py', 'server.js'],
    'a TypeScript program at the root': ['tool.py', 'server.mts'],
    'components further in': ['app.py', 'web/src/App.tsx'],
    'only JavaScript': ['static/app.js'],
  }
  for (const [name, files] of Object.entries(needing)) {
    test(`not with ${name}`, async () => {
      expect(await isOtherLanguage(project(...files))).toBe(false)
    })
  }

  test('not one it can’t look through: too large, or gone', async () => {
    const root = project('app.py')
    mkdirSync(join(root, 'data'))
    for (let i = 0; i < 5000; i++) writeFileSync(join(root, 'data', `${i}.txt`), '')
    expect(await isOtherLanguage(root)).toBe(false)
    expect(await isOtherLanguage(join(root, 'nowhere'))).toBe(false)
  })

  test('links aren’t followed, round in circles or out of the project', async () => {
    const elsewhere = project('package.json')
    const root = project('app.py')
    symlinkSync(root, join(root, 'again'), 'junction')
    symlinkSync(elsewhere, join(root, 'other'), 'junction')
    expect(await isOtherLanguage(root)).toBe(true)
  })
})
