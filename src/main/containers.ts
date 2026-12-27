import { IS_WINDOWS } from '../shared/platform'
import { descendants, listenersOn } from './ports'
import { execFile } from './process'
import { realRelative } from './project'

/** The programs behind `docker compose up`, which stay for as long as it shows its output. */
const CLIENTS = new Set(['docker', 'docker-compose'])
/** What Docker Compose notes on each container: its project's folder and its service's name */
const LABEL = 'com.docker.compose'
const ABOUT = `{{.Label "${LABEL}.project.working_dir"}}\\t{{.Label "${LABEL}.service"}} {{.Image}}`
/** What runs beside an app and prints an address with a page too. Never the app itself. */
const TOOLS =
  /mailpit|mailhog|mailcatcher|maildev|mailtrap|smtp4dev|inbucket|adminer|pgadmin|phpmyadmin|pgweb|mongo-?express|redis-?(commander|insight)|minio|studio|storybook|swagger|grafana|prometheus|kibana|jaeger|zipkin|portainer|traefik|keycloak|localstack|verdaccio/i

/** Where the Docker that's asked runs */
const HOST = '{{.Endpoints.docker.Host}}'

/** A program's output; null when it failed, took too long or isn't there. */
function run(command: string, args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<string | null>((resolve) => {
    execFile(command, args, { timeout: 3000, env }, (error, stdout) =>
      resolve(error ? null : String(stdout)),
    )
  })
}

/** Whether `root`, or something it started, runs containers, from `ps` output with names. */
export function runsContainers(table: string, root: number) {
  const ours = new Set(descendants(table, root))
  return table.split('\n').some((line) => {
    const [, pid, program] = /^\s*(\d+)\s+\d+\s+\d+\s+(.*?)\s*$/.exec(line) ?? []
    return ours.has(Number(pid)) && CLIENTS.has(program?.split('/').at(-1) ?? '')
  })
}

/**
 * Whether `port` is that of a container of `folder`'s own, run by the command `root` (`docker
 * compose up`). Docker listens there itself, a program that belongs to no project, so nothing but
 * Docker can tell this container's port from another project's, or from any other program's. When
 * in doubt it's not: several containers or programs on the port, one started some other way, a
 * mail catcher or database viewer. Windows doesn't list its programs' names
 * cheaply, and isn't asked.
 */
export async function isOwnContainer(
  port: number,
  root: number,
  folder: string,
  shellEnv: () => Promise<NodeJS.ProcessEnv>,
) {
  if (IS_WINDOWS) return false
  const env = await shellEnv()
  const table = await run('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid=,comm='], env)
  if (table === null || !runsContainers(table, root)) return false
  const [host, out] = await Promise.all([
    run('docker', ['context', 'inspect', '--format', HOST], env),
    run('docker', ['ps', '--filter', `publish=${port}`, '--format', ABOUT], env),
  ])
  // Another computer's Docker has its ports there; what answers on this one is something else.
  if (!host?.startsWith('unix:')) return false
  const [container, ...others] = out?.trimEnd().split('\n') ?? []
  const [from, name = ''] = container?.split('\t') ?? []
  if (!from || others.length > 0 || TOOLS.test(name)) return false
  if ((await realRelative(folder, from)) === null) return false
  // On a Mac another program can have the port too, on 127.0.0.1 alone, and then it answers.
  const holders = await listenersOn(port)
  return holders !== null && new Set(holders.map((l) => l.pid)).size <= 1
}
