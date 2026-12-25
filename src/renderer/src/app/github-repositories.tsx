import { useCallback, useEffect, useRef, useState } from 'react'
import type { GitHubRepository, GitHubState } from '../../../shared/github'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { TechnicalDetails } from '../lib/disclosure'
import { readableError } from '../lib/errors'
import { InlineError } from '../lib/field'
import { GitHubMark } from '../lib/github-mark'
import { ExternalLink } from '../lib/icons'
import { GroupLabel } from '../lib/surface'
import { Button } from '../lib/ui'
import { useAction } from '../settings/use-action'
import { StartRow, StartRows } from './start-row'

/** Said when the user closes the browser sign-in themselves: not an error. */
const SIGN_IN_CANCELLED = 'Sign-in was cancelled.'

/**
 * GitHub for the Clone form: the connection and the repositories Gui may see. Read when the
 * form opens, and again when the window comes back into focus from the browser, where the
 * user connects or chooses repositories.
 */
export function useGitHub(active: boolean) {
  const [state, setState] = useState<GitHubState | null>(null)
  const live = useRef(true)
  const reload = useCallback(async (refresh = true) => {
    const next = await gui.getGitHub(refresh)
    if (live.current) setState(next)
  }, [])
  useEffect(() => {
    if (!active) return
    live.current = true
    const read = () => void reload(false).catch(() => undefined)
    const refresh = () => void reload().catch(() => undefined)
    read()
    window.addEventListener('focus', refresh)
    return () => {
      live.current = false
      window.removeEventListener('focus', refresh)
    }
  }, [active, reload])
  return { state, reload }
}

/** `owner/repo`, from what the user typed (`github.com/owner/repo.git` and the like). */
function repositoryName(value: string) {
  return value
    .trim()
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase()
}

/** A connected repository the typed value names exactly, to clone with GitHub's access. */
export function matchRepository(value: string, state: GitHubState | null) {
  const name = repositoryName(value)
  return state?.repositories.find((repo) => repo.fullName.toLowerCase() === name) ?? null
}

/**
 * A clone's error as main says it (main/clone.ts): what happened in Gui's words on its first
 * line, and what git said, if anything, after it, for Details.
 */
export function cloneError(message: string) {
  const cut = message.indexOf('\n')
  if (cut < 0) return { said: message, git: '' }
  return { said: message.slice(0, cut), git: message.slice(cut + 1).trim() }
}

/** The most repositories listed; typing narrows the rest. The form keeps room for this many. */
const LISTED = 8

/**
 * Under the Clone form's buttons: the user's GitHub repositories, filtered by what's typed,
 * as plain rows that each clone with GitHub's access. Without GitHub connected, a way to
 * connect it here.
 */
export function GitHubRepositories({
  github,
  filter,
  busy,
  problem,
  onClone,
  className,
}: {
  github: ReturnType<typeof useGitHub>
  filter: string
  /** What the form is cloning: what was typed, a repository's id, or nothing */
  busy: 'typed' | number | null
  /** What went wrong, and with what: said under a repository's row when it's one of these */
  problem: { about: 'typed' | number; message: string } | null
  onClone: (id: number) => void
  className?: string
}) {
  const { state, reload } = github
  const connect = useAction()
  const manage = useAction()
  if (!state?.configured) return null

  if (!state.profile) {
    return (
      <div className={cn('flex flex-col gap-2', className)}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button
            icon={GitHubMark}
            loading={connect.pending}
            disabled={busy !== null}
            onClick={() =>
              void connect.run(async () => {
                try {
                  await gui.connectGitHub()
                } catch (err) {
                  if (readableError(err) === SIGN_IN_CANCELLED) return
                  throw err
                }
                await reload()
              })
            }
          >
            {connect.pending ? 'Waiting for GitHub…' : 'Connect GitHub'}
          </Button>
          {connect.pending ? (
            <Button variant="ghost" onClick={() => void gui.cancelAccountSignIn()}>
              Cancel
            </Button>
          ) : (
            <p className="text-small text-muted">Clone your repositories, private ones included.</p>
          )}
        </div>
        {connect.pending && (
          <p className="text-small text-muted">
            Sign in to GitHub in your browser and allow Gui, then come back here.
          </p>
        )}
        {connect.error && <InlineError>{connect.error}</InlineError>}
      </div>
    )
  }

  const name = repositoryName(filter)
  const repos = state.repositories.filter((repo) => repo.fullName.toLowerCase().includes(name))
  return (
    <section aria-labelledby="github-repositories" className={cn('flex flex-col gap-2', className)}>
      <div className="flex items-center justify-between gap-2">
        <GroupLabel id="github-repositories" as="h2">
          Your GitHub repositories
        </GroupLabel>
        {/* Out of the line's height, so the rows sit as close under it as under the recents' */}
        <div className="-my-1.5">
          <Button
            size="sm"
            variant="ghost"
            bleed="end"
            trailingIcon={ExternalLink}
            loading={manage.pending}
            onClick={() => void manage.run(() => gui.manageGitHub())}
          >
            Choose on GitHub
          </Button>
        </div>
      </div>
      {state.repositories.length === 0 ? (
        <p className="text-small text-muted">
          Choose which repositories Gui can see on GitHub. An organization may need to approve Gui
          first.
        </p>
      ) : repos.length > 0 ? (
        <StartRows aria-labelledby="github-repositories">
          {repos.slice(0, LISTED).map((repo) => (
            <RepositoryRow
              key={repo.id}
              repo={repo}
              busy={busy === repo.id}
              disabled={busy !== null && busy !== repo.id}
              problem={problem?.about === repo.id ? problem.message : null}
              onClone={onClone}
            />
          ))}
        </StartRows>
      ) : (
        <p className="text-small text-muted">
          None of yours match. Clone… copies it by its address.
        </p>
      )}
      {repos.length > LISTED && (
        <p className="text-small text-subtle tabular-nums">
          {(repos.length - LISTED).toLocaleString()} more. Type to narrow the list.
        </p>
      )}
      {manage.error && <InlineError>{manage.error}</InlineError>}
    </section>
  )
}

/** One repository, as "owner/name": pressing it clones it, asking where to save it first. */
function RepositoryRow({
  repo,
  busy,
  disabled,
  problem,
  onClone,
}: {
  repo: GitHubRepository
  busy: boolean
  disabled: boolean
  problem: string | null
  onClone: (id: number) => void
}) {
  const owner = repo.fullName.slice(0, repo.fullName.indexOf('/') + 1)
  const error = problem ? cloneError(problem) : null
  return (
    <StartRow
      name={
        <>
          <span className="text-muted">{owner}</span>
          {repo.fullName.slice(owner.length)}
        </>
      }
      detail={repo.private ? 'Private' : undefined}
      title={repo.fullName}
      pointed="Clone…"
      busy={busy}
      disabled={disabled}
      onClick={() => onClone(repo.id)}
    >
      {error && (
        <div className="flex flex-col gap-1 px-2 pb-2">
          <InlineError>{error.said}</InlineError>
          {error.git && <TechnicalDetails text={error.git} />}
        </div>
      )}
    </StartRow>
  )
}
