// extra.mjs <folder> <kind...>: each kind's project, made from today's newest (make.mjs) and changed as the kind says; installed
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [, , base, ...kinds] = process.argv
const OF = { 'next-before': 'next-client', 'next-above': 'next-client', 'pages-before': 'next-pages', 'next-base': 'next-client', 'next-webpack': 'next-client', next15: 'next-client', 'next15-webpack': 'next-client', mono: 'next-client', 'vite-react18': 'vite-react', 'vite-base': 'vite-react', 'vite-tagged': 'vite-react', 'vite-nomap': 'vite-react', 'vite-inspector': 'vite-react', 'next-compiler': 'next-client' }
const sh = (cmd, cwd) => { const r = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', timeout: 600000, maxBuffer: 1 << 28 }); if (r.status) console.log('FAILED', cmd, (r.stdout + r.stderr).slice(-1500)); return r }
for (const kind of kinds) {
  const from = OF[kind] ?? kind, dir = join(base, kind)
  if (existsSync(dir)) continue
  const made = join(base, 'made', from)
  if (!existsSync(made)) console.log(sh(`node typed/make.mjs "${join(base, 'made')}" ${from}`).stdout)
  cpSync(made, dir, { recursive: true })
  const file = join(dir, 'package.json'), pkg = JSON.parse(readFileSync(file, 'utf8'))
  if (kind.startsWith('next15')) { pkg.dependencies.next = '15'; if (pkg.devDependencies['eslint-config-next']) pkg.devDependencies['eslint-config-next'] = '15'; rmSync(join(dir, 'package-lock.json'), { force: true }) }
  if (kind === 'vite-react18') { for (const k of ['react', 'react-dom']) pkg.dependencies[k] = '18'; for (const k of ['@types/react', '@types/react-dom']) pkg.devDependencies[k] = '18'; rmSync(join(dir, 'package-lock.json'), { force: true }) }
  if (kind === 'vite-tagged') pkg.devDependencies['lovable-tagger'] = 'latest'
  if (kind === 'vite-inspector') pkg.devDependencies['code-inspector-plugin'] = 'latest'
  if (kind === 'next-compiler') pkg.devDependencies['babel-plugin-react-compiler'] = 'latest'
  writeFileSync(file, JSON.stringify(pkg, null, 2))
  if (kind === 'next-compiler') writeFileSync(join(dir, 'next.config.ts'), "export default { reactCompiler: true }\n")
  if (kind === 'vite-tagged') writeFileSync(join(dir, 'vite.config.ts'), "import { defineConfig } from 'vite'\nimport react from '@vitejs/plugin-react'\nimport { componentTagger } from 'lovable-tagger'\nexport default defineConfig({ plugins: [react(), componentTagger()] })\n")
  if (kind === 'vite-inspector') writeFileSync(join(dir, 'vite.config.ts'), "import { defineConfig } from 'vite'\nimport react from '@vitejs/plugin-react'\nimport { codeInspectorPlugin } from 'code-inspector-plugin'\nexport default defineConfig({ plugins: [codeInspectorPlugin({ bundler: 'vite' }), react()] })\n")
  // Many small plugins of people's own change a word and give no map
  if (kind === 'vite-nomap') writeFileSync(join(dir, 'vite.config.ts'), "import { defineConfig } from 'vite'\nimport react from '@vitejs/plugin-react'\nconst words = { name: 'words', enforce: 'pre' as const, transform(code: string, id: string) { if (/src.*\\.tsx$/.test(id)) return { code: code.replaceAll('{title}', '{(title)}'), map: null } } }\nexport default defineConfig({ plugins: [words, react()] })\n")
  if (kind === 'next-base') writeFileSync(join(dir, 'next.config.ts'), "export default { basePath: '/base' }\n")
  if (kind === 'mono') {
    rmSync(join(dir, 'package-lock.json'), { force: true })
    mkdirSync(join(dir, 'apps')); mkdirSync(join(dir, 'packages/ui'), { recursive: true })
    const moved = join(base, 'mono-web'); mkdirSync(moved)
    for (const f of ['app', 'public', 'package.json', 'next.config.ts', 'tsconfig.json', 'postcss.config.mjs', 'next-env.d.ts']) if (existsSync(join(dir, f))) renameSync(join(dir, f), join(moved, f))
    cpSync(moved, join(dir, 'apps/web'), { recursive: true }); cpSync(moved, join(dir, 'apps/admin'), { recursive: true }); rmSync(moved, { recursive: true })
    for (const a of ['web', 'admin']) { const f = join(dir, 'apps', a, 'package.json'), p = JSON.parse(readFileSync(f, 'utf8')); p.name = a; writeFileSync(f, JSON.stringify(p, null, 2)) }
    writeFileSync(join(dir, 'packages/ui/package.json'), JSON.stringify({ name: 'ui', version: '1.0.0' }))
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'mono', private: true, workspaces: ['apps/*', 'packages/*'] }))
  }
  const r = sh('npm install --no-audit --no-fund --legacy-peer-deps', dir)
  console.log('READY', kind, r.status, ['next', 'react', 'vite', '@vitejs/plugin-react', '@tanstack/react-start', '@tanstack/devtools-vite', 'preact'].flatMap((n) => { try { return [`${n}@${JSON.parse(readFileSync(join(dir, 'node_modules', n, 'package.json'), 'utf8')).version}`] } catch { return [] } }).join(' '))
}
