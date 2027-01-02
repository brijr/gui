// make.mjs <folder> <name...>: a fresh project of each, as its maker's own command gives it today
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [, , base, ...names] = process.argv
mkdirSync(base, { recursive: true })
const vite = (t, more = '') => `npm create vite@latest NAME -- --template ${t} --no-interactive ${more}`
export const MAKE = {
  'next-app': 'npx -y create-next-app@latest NAME --yes --ts --app --tailwind --eslint --no-src-dir --use-npm --skip-install --disable-git',
  'next-client': 'npx -y create-next-app@latest NAME --yes --ts --app --tailwind --eslint --no-src-dir --use-npm --skip-install --disable-git',
  'next-pages': 'npx -y create-next-app@latest NAME --yes --ts --no-app --tailwind --eslint --no-src-dir --use-npm --skip-install --disable-git',
  'next-canary': 'npx -y create-next-app@canary NAME --yes --ts --app --tailwind --eslint --no-src-dir --use-npm --skip-install --disable-git',
  'vite-ui': [vite('react-ts'), { deps: { '@mui/material': 'latest', '@emotion/react': 'latest', '@emotion/styled': 'latest', antd: 'latest', 'react-router-dom': 'latest', 'framer-motion': 'latest', 'lucide-react': 'latest', '@base-ui/react': 'latest' } }], 'vite-ui18': [vite('react-ts'), { deps: { react: '^18.3.1', 'react-dom': '^18.3.1', '@mui/material': 'latest', '@emotion/react': 'latest', '@emotion/styled': 'latest', antd: 'latest', 'react-router-dom': 'latest', 'framer-motion': 'latest', 'lucide-react': 'latest', '@base-ui/react': 'latest' } }],
  'vite-react': vite('react-ts'), 'vite-react-js': vite('react'), 'vite-vue': vite('vue-ts'), 'vite-svelte': vite('svelte-ts'), 'vite-solid': vite('solid-ts'),
  'vite-preact': vite('preact-ts'), 'vite-vanilla': vite('vanilla-ts'), 'vite-beta': [vite('react-ts'), { deps: { vite: 'beta' } }], 'vue-rc': [vite('vue-ts'), { deps: { vue: 'rc' } }],
  'create-vue': 'npm create vue@latest NAME -- --ts --router',
  sveltekit: 'npx -y sv@latest create NAME --template minimal --types ts --no-add-ons --no-install', 'sveltekit-demo': 'npx -y sv@latest create NAME --template demo --types ts --no-add-ons --no-install',
  nuxt: 'npx -y nuxi@latest init NAME --template minimal --packageManager npm --no-install --no-gitInit --no-modules',
  'nuxt-alpha': ['npx -y nuxi@latest init NAME --template minimal --packageManager npm --no-install --no-gitInit --no-modules', { deps: { nuxt: 'alpha' } }],
  astro: 'npm create astro@latest NAME -- --template basics --no-install --no-git --yes --skip-houston',
  'react-router': 'npx -y create-react-router@latest NAME --yes --no-install --no-git-init',
  remix: 'npx -y remix@latest new NAME',
  tanstack: 'npx -y @tanstack/cli@latest create NAME --yes --no-install --no-git --package-manager npm',
  angular: 'npx -y @angular/cli@latest new NAME --defaults --skip-install --skip-git --package-manager npm',
  qwik: 'npm create qwik@latest empty NAME', solidstart: 'TTY npm create solid@latest NAME -- --solidstart --ts --template basic',
  'expo-app': 'npx -y create-expo-app@latest NAME --yes --no-install', 'expo-59': 'npx -y create-expo-app@latest NAME --yes --no-install --template default@next',
  'gatsby-site': 'TTY npm init gatsby@latest -- -y NAME', docusaurus: 'npx -y create-docusaurus@latest NAME classic --typescript --package-manager npm --skip-install',
  eleventy: null, 'vite-plus': 'npm create vite-plus@latest -- vite:application --directory NAME --no-interactive',
  'vp-monorepo': 'npm create vite-plus@latest -- vite:monorepo --directory NAME --no-interactive',
  'create-turbo': 'npx -y create-turbo@latest NAME -m npm --skip-install --no-git',
  storybook: [vite('react-ts'), { storybook: true }],
  'pnpm-vite': [vite('react-ts'), { pm: 'pnpm' }], 'bun-vite': [vite('react-ts'), { pm: 'bun' }], 'yarn-vite': [vite('react-ts'), { pm: 'yarn' }], 'pnpm-next': ['npx -y create-next-app@latest NAME --yes --ts --app --tailwind --eslint --no-src-dir --use-pnpm --skip-install --disable-git', { pm: 'pnpm' }], 'bun-next': ['npx -y create-next-app@latest NAME --yes --ts --app --tailwind --eslint --no-src-dir --use-bun --skip-install --disable-git', { pm: 'bun' }],
  lovable: [vite('react-ts'), { dev: { 'lovable-tagger': 'latest' }, lovable: true }],
  'laravel-react': 'composer create-project --no-interaction --no-progress -q laravel/react-starter-kit NAME',
  laravel: 'composer create-project --no-interaction --no-progress -q laravel/laravel NAME',
}
const sh = (cmd, cwd, ms = 300000) => spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', timeout: ms, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '', NEXT_TELEMETRY_DISABLED: '1', NUXT_TELEMETRY_DISABLED: '1', ASTRO_TELEMETRY_DISABLED: '1', GATSBY_TELEMETRY_DISABLED: '1', NG_CLI_ANALYTICS: 'false', npm_config_yes: 'true' } })
const strip = (s) => (s ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\u2800-\u28ff]/g, '')
for (const name of names) {
  const dir = join(base, name), made = MAKE[name], [cmd, more = {}] = Array.isArray(made) ? made : [made], t = Date.now()
  rmSync(dir, { recursive: true, force: true })
  let out = ''
  if (name === 'eleventy') {
    mkdirSync(dir)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', scripts: { start: 'eleventy --serve', build: 'eleventy' }, devDependencies: { '@11ty/eleventy': 'latest' } }, null, 2))
    writeFileSync(join(dir, 'index.html'), '---\ntitle: My site\n---\n<!doctype html>\n<html>\n<head><title>{{ title }}</title></head>\n<body>\n<h1>Hello from Eleventy</h1>\n<p>A plain paragraph here</p>\n</body>\n</html>\n')
  } else {
    const said = cmd.replaceAll('NAME', name), r = sh(said.startsWith('TTY ') ? `(for i in 1 2 3 4 5 6; do sleep 4; printf '\\r'; done) | script -qec "${said.slice(4)}" /dev/null` : said, base); out = strip(r.stdout + r.stderr)
    if (r.status !== 0 || !existsSync(join(dir, 'package.json'))) { console.log('MAKE ' + JSON.stringify({ name, failed: r.status ?? r.signal, out: out.slice(-1500) })); continue }
  }
  const file = join(dir, 'package.json'), pkg = JSON.parse(readFileSync(file, 'utf8'))
  for (const [k, v] of Object.entries(more.deps ?? {})) { if (pkg.devDependencies?.[k]) pkg.devDependencies[k] = v; else (pkg.dependencies ??= {})[k] = v }
  for (const [k, v] of Object.entries(more.dev ?? {})) (pkg.devDependencies ??= {})[k] = v
  writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n')
  if (more.lovable) writeFileSync(join(dir, 'vite.config.ts'), "import { defineConfig } from 'vite'\nimport react from '@vitejs/plugin-react'\nimport { componentTagger } from 'lovable-tagger'\nexport default defineConfig(({ mode }) => ({ server: { host: '::', port: 8080 }, plugins: [react(), mode === 'development' && componentTagger()].filter(Boolean) }))\n")
  if (more.pm && !pkg.packageManager) {
    // As these people have it: their own lockfile, made by their own version.
    for (const f of ['package-lock.json']) rmSync(join(dir, f), { force: true })
    const r = sh(more.pm === 'yarn' ? 'yarn install --mode=update-lockfile || yarn install' : more.pm === 'pnpm' ? 'pnpm install --lockfile-only' : 'bun install --lockfile-only', dir); out += strip(r.stdout + r.stderr).slice(-400)
  }
  if (!more.pm && !more.storybook && name !== 'vite-plus' && !existsSync(join(dir, 'package-lock.json'))) { const r = sh('npm install --package-lock-only --no-audit --no-fund', dir); if (r.status) out += 'LOCK ' + strip(r.stderr).slice(-500) }
  if (more.storybook) { const r = sh('npm install --no-audit --no-fund && npx -y storybook@latest init --yes --no-dev', dir, 600000); out += strip(r.stdout + r.stderr).slice(-900) }
  const now = JSON.parse(readFileSync(file, 'utf8'))
  console.log('MAKE ' + JSON.stringify({ name, s: Math.round((Date.now() - t) / 1000), scripts: now.scripts, deps: now.dependencies, dev: now.devDependencies, packageManager: now.packageManager, modules: existsSync(join(dir, 'node_modules')), out: out.slice(-250) }))
  sh('git init -q && git add -A && git -c user.name=t -c user.email=t@example.com commit -q -m start', dir)
}
