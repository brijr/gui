import { afterAll, afterEach, expect, mock, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as ports from '../src/main/ports'
import * as proc from '../src/main/process'
import { IS_WINDOWS } from '../src/shared/platform'

/* Docker and `ps` answer by hand; who listens on a port too. */
const realPorts = { ...ports }
const realProcess = { ...proc }
let driven = false
let table = ''
let holders: ports.Listener[] | null = []
mock.module('../src/main/ports', () => ({
  ...realPorts,
  listenersOn: async (port: number) => (driven ? holders : realPorts.listenersOn(port)),
}))
mock.module('../src/main/process', () => ({
  ...realProcess,
  execFile: (
    file: string,
    args: string[],
    options: Parameters<typeof realProcess.execFile>[2],
    done: (...all: unknown[]) => void,
  ) =>
    driven && file === '/bin/ps'
      ? void done(null, table, '')
      : realProcess.execFile(file, args, options, done as never),
}))
const { isOwnContainer, runsContainers } = await import('../src/main/containers')

const root = mkdtempSync(join(tmpdir(), 'gui-containers-'))
const project = join(root, 'shop')
const elsewhere = join(root, 'blog')
for (const dir of [project, join(project, 'deploy'), elsewhere, join(root, 'bin')])
  mkdirSync(dir, { recursive: true })
const env = { ...process.env, PATH: `${join(root, 'bin')}:/usr/bin:/bin` }

/** A `docker` whose `ps` prints `said`; it keeps what it was asked. */
function docker(said: string, code = 0, host = 'unix:///var/run/docker.sock') {
  const file = join(root, 'bin', 'docker')
  writeFileSync(join(root, 'said'), said)
  const lines = [
    '#!/bin/sh',
    `if [ "$1" = context ]; then echo '${host}'; exit; fi`,
    `echo "$@" > '${root}/asked'`,
    `cat '${root}/said'`,
    `exit ${code}`,
  ]
  writeFileSync(file, `${lines.join('\n')}\n`)
  chmodSync(file, 0o755)
}

/** A line of `docker ps`: the folder Compose noted, the service and its image */
const web = (folder: string, service = 'web', image = 'shop-web') =>
  `${folder}\t${service} ${image}\n`

const COMPOSE = [
  '    1     0     1 /sbin/launchd',
  '  500     1   500 /bin/zsh',
  '  501   500   500 npm run dev',
  '  502   501   500 /usr/local/bin/docker',
  '  503   502   500 /Users/me/.docker/cli-plugins/docker-compose',
  '  900     1   900 /Applications/Docker.app/Contents/MacOS/com.docker.backend',
].join('\n')
const DOCKER = { pid: 900, host: '*' }

const own = () => {
  driven = true
  return isOwnContainer(3000, 500, project, async () => env)
}
afterEach(() => {
  driven = false
  table = COMPOSE
  holders = [DOCKER, DOCKER]
})
afterAll(() => {
  mock.module('../src/main/ports', () => realPorts)
  mock.module('../src/main/process', () => realProcess)
  rmSync(root, { recursive: true, force: true })
})
table = COMPOSE
holders = [DOCKER, DOCKER]

test('a command runs containers when a docker of its own does', () => {
  expect(runsContainers(COMPOSE, 500)).toBe(true)
  // Another terminal's, and Docker's own program, are nobody's sign.
  expect(runsContainers(COMPOSE, 900)).toBe(false)
  expect(runsContainers('  500     1   500 /bin/zsh\n  501   500   500 node docker', 500)).toBe(
    false,
  )
})

const posix = IS_WINDOWS ? test.skip : test

posix("a container of the project's own compose file is its own", async () => {
  docker(web(project))
  expect(await own()).toBe(true)
  const command = readFileSync(join(root, 'asked'), 'utf8')
  expect(command).toContain('--filter publish=3000')
  expect(command).toContain('{{.Image}}')
  docker(web(join(project, 'deploy')))
  expect(await own()).toBe(true)
})

posix('a mail catcher or database viewer beside the app is not the app', async () => {
  for (const [service, image] of [
    ['mail', 'axllent/mailpit:latest'],
    ['adminer', 'adminer'],
    ['db-ui', 'dpage/pgadmin4'],
    ['storybook', 'shop-storybook'],
  ] as const) {
    docker(web(project, service, image))
    expect(await own()).toBe(false)
  }
})

posix("another project's isn't, nor one compose didn't start, nor one of several", async () => {
  for (const said of [
    web(elsewhere),
    web(root),
    '\t some-image\n',
    '',
    web(project) + web(elsewhere),
    `${web(project)}\t some-image\n`,
    web(join(project, 'gone')),
  ]) {
    docker(said)
    expect(await own()).toBe(false)
  }
})

posix('nor when Docker fails, isn’t there, or this command runs none', async () => {
  docker(web(project), 1)
  expect(await own()).toBe(false)
  rmSync(join(root, 'bin', 'docker'))
  expect(await own()).toBe(false)
  docker(web(project))
  table = COMPOSE.replace(/^ {2}50[23].*$/gm, '')
  rmSync(join(root, 'asked'), { force: true })
  expect(await own()).toBe(false)
  expect(() => readFileSync(join(root, 'asked'))).toThrow()
})

posix('nor when another program has the port beside Docker, or nobody can say', async () => {
  docker(web(project))
  holders = [DOCKER, { pid: 77, host: '127.0.0.1' }]
  expect(await own()).toBe(false)
  holders = null
  expect(await own()).toBe(false)
  // Linux: Docker's own program is root's, which isn't named.
  holders = [
    { pid: 0, host: '*' },
    { pid: 0, host: '[::]' },
  ]
  expect(await own()).toBe(true)
})

posix("nor when Docker runs on another computer, whose ports aren't here", async () => {
  docker(web(project), 0, 'ssh://me@server')
  expect(await own()).toBe(false)
  docker(web(project), 0, 'tcp://10.0.0.5:2375')
  expect(await own()).toBe(false)
})
