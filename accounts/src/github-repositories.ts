import type { GitHubRepository } from '../../src/shared/github'

export interface ConnectedRepository extends GitHubRepository {
  installationId: number
}

type ReadGitHub = <T>(token: string, path: string) => Promise<T>
interface RepositoryPage {
  total_count?: number
  repositories: { id: number; full_name: string; private: boolean }[]
}

const CONCURRENCY = 4
const PAGE = 100
/** Pages of one installation asked for together. A listing wastes at most all but the first. */
const TOGETHER = 3
const HINT_TTL_MS = 10 * 60_000
const MAX_ACCOUNTS = 32
const MAX_HINTS = 5000

/** Where a listing had a repository: its installation, and the page of that installation. */
interface Place {
  installation: number
  page: number
}
/** What a listing's walks share: how many are running, and how many pages each may ask for. */
interface Pace {
  running: number
  together: number
}
const ONE_BY_ONE: Pace = { running: 1, together: 1 }

/** Discovery hints narrow a fresh access check; they never authorize a mutation. */
export class GitHubRepositories {
  private hints = new Map<string, { until: number; repositories: Map<number, Place | undefined> }>()

  constructor(
    private readonly read: ReadGitHub,
    private readonly missing: (error: unknown) => boolean = () => false,
  ) {}

  async list(token: string, account: string): Promise<ConnectedRepository[]> {
    const output: ConnectedRepository[] = []
    const places = new Map<number, Place>()
    const pace: Pace = { running: 0, together: TOGETHER }
    for (let page = 1; ; page++) {
      const { installations } = await this.read<{ installations: { id: number }[] }>(
        token,
        `/user/installations?per_page=100&page=${page}`,
      )
      const batches: ConnectedRepository[][] = Array.from(
        { length: installations.length },
        () => [],
      )
      let next = 0
      let failure: unknown
      pace.running = Math.min(CONCURRENCY, installations.length)
      await Promise.all(
        Array.from({ length: pace.running }, async () => {
          while (next < installations.length && failure === undefined) {
            const index = next++
            try {
              batches[index] = await this.inInstallation(token, installations[index].id, pace)
            } catch (error) {
              failure = error
            }
          }
          pace.running--
        }),
      )
      // Wait for in-flight requests before rejecting, so failures cannot leave discovery running.
      if (failure !== undefined) throw failure
      for (const batch of batches) {
        output.push(...batch)
        // Every page but an installation's last is full, so the position tells the page.
        for (const [index, { id, installationId: installation }] of batch.entries())
          places.set(id, { installation, page: Math.floor(index / PAGE) + 1 })
      }
      if (installations.length < 100) break
    }
    const repositories = [...new Map(output.map((repo) => [repo.id, repo])).values()].sort((a, b) =>
      a.fullName.localeCompare(b.fullName),
    )
    this.remember(account, repositories, places)
    return repositories
  }

  async find(token: string, account: string, id: number): Promise<ConnectedRepository | null> {
    const hints = this.hints.get(account)
    const place = hints && hints.until > Date.now() ? hints.repositories.get(id) : undefined
    if (place) {
      // This endpoint filters by the current user's AND app's access on every request.
      if (place.page > 1) {
        // Look where it was. If it isn't there, that cost one request and decides nothing.
        const { found } = await this.page(token, place.installation, place.page).catch((error) => {
          if (this.missing(error)) return { found: [] }
          throw error
        })
        const fresh = found.find((repo) => repo.id === id)
        if (fresh) return fresh
      }
      const fresh = (await this.inInstallation(token, place.installation, ONE_BY_ONE, id)).find(
        (repo) => repo.id === id,
      )
      if (fresh) return fresh
      hints?.repositories.delete(id)
    }
    // A missing/moved installation, new process, or expired hint falls back to fresh discovery.
    return (await this.list(token, account)).find((repo) => repo.id === id) ?? null
  }

  private async page(token: string, installation: number, page: number) {
    const { total_count: total, repositories } = await this.read<RepositoryPage>(
      token,
      `/user/installations/${installation}/repositories?per_page=${PAGE}&page=${page}`,
    )
    const found = repositories.map(
      (repo): ConnectedRepository => ({
        id: repo.id,
        fullName: repo.full_name,
        private: repo.private,
        installationId: installation,
      }),
    )
    return { total, found }
  }

  /**
   * An installation's repositories, page after page until one isn't full. GitHub's count lets it
   * ask for the next pages early, but they're only used if the list held still meanwhile.
   */
  private async inInstallation(token: string, installation: number, pace: Pace, target?: number) {
    const output: ConnectedRepository[] = []
    const seen = new Set<number>()
    for (let page = 1, last = 1; ; ) {
      // The walks running share the four requests, so this never adds up to more than that.
      const share = Math.min(pace.together, Math.floor(CONCURRENCY / pace.running))
      const answers = await Promise.allSettled(
        Array.from({ length: Math.max(1, Math.min(share, last - page + 1)) }, (_, early) =>
          this.page(token, installation, page + early),
        ),
      )
      let counted: number | undefined
      for (const [early, answer] of answers.entries()) {
        // The page before it was full, so this one counts. Refused ends the walk: no retries.
        if (answer.status === 'rejected') {
          if (this.missing(answer.reason)) return []
          throw answer.reason
        }
        const { total, found } = answer.value
        if (!early) counted = total
        // The list changed: what was asked for early is dropped, and it's one page at a time now.
        const changed = total !== counted || found.some((repo) => seen.has(repo.id))
        if (changed) pace.together = 1
        if (changed && early) break
        for (const repo of found) seen.add(repo.id)
        output.push(...found)
        page++
        if (target !== undefined && seen.has(target)) return output
        if (found.length < PAGE) {
          // The count promised more than there was, so it isn't used again.
          if (early < answers.length - 1) pace.together = 1
          return output
        }
        if (changed) break
      }
      last = Math.floor((counted ?? 0) / PAGE) + 1
    }
  }

  private remember(
    account: string,
    repositories: ConnectedRepository[],
    places: Map<number, Place>,
  ) {
    const now = Date.now()
    for (const [key, entry] of this.hints) if (entry.until <= now) this.hints.delete(key)
    this.hints.delete(account)
    this.hints.set(account, {
      until: now + HINT_TTL_MS,
      repositories: new Map(
        repositories.slice(0, MAX_HINTS).map((repo) => [repo.id, places.get(repo.id)]),
      ),
    })
    while (this.hints.size > MAX_ACCOUNTS) {
      const oldest = this.hints.keys().next().value
      if (oldest !== undefined) this.hints.delete(oldest)
    }
  }
}
