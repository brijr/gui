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
const HINT_TTL_MS = 10 * 60_000
const MAX_ACCOUNTS = 32
const MAX_HINTS = 5000

type Gate = <T>(run: () => Promise<T>) => Promise<T>
/** At most `CONCURRENCY` of a listing's requests at once, whichever installation they're for. */
function gate(): Gate {
  let active = 0
  const waiting: (() => void)[] = []
  return async (run) => {
    if (active < CONCURRENCY) active++
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      return await run()
    } finally {
      // A finished request hands its place to the next one waiting.
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}

/** Where a listing had a repository: its installation, and the page of that installation. */
interface Place {
  installation: number
  page: number
}

/** Discovery hints narrow a fresh access check; they never authorize a mutation. */
export class GitHubRepositories {
  private hints = new Map<string, { until: number; repositories: Map<number, Place> }>()

  constructor(
    private readonly read: ReadGitHub,
    private readonly missing: (error: unknown) => boolean = () => false,
  ) {}

  async list(token: string, account: string): Promise<ConnectedRepository[]> {
    const output: ConnectedRepository[] = []
    const places = new Map<number, Place>()
    const limit = gate()
    for (let page = 1; ; page++) {
      const { installations } = await this.read<{ installations: { id: number }[] }>(
        token,
        `/user/installations?per_page=100&page=${page}`,
      )
      const batches: ConnectedRepository[][][] = Array.from(
        { length: installations.length },
        () => [],
      )
      let next = 0
      let failure: unknown
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, installations.length) }, async () => {
          while (next < installations.length && failure === undefined) {
            const index = next++
            try {
              batches[index] = await this.inInstallation(token, installations[index].id, limit)
            } catch (error) {
              failure = error
            }
          }
        }),
      )
      // Wait for in-flight requests before rejecting, so failures cannot leave discovery running.
      if (failure !== undefined) throw failure
      batches.forEach((pages, index) => {
        pages.forEach((found, before) => {
          const place = { installation: installations[index].id, page: before + 1 }
          for (const repo of found) places.set(repo.id, place)
          output.push(...found)
        })
      })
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
      const { found } = await this.page(token, place.installation, place.page).catch((error) => {
        if (this.missing(error)) return { found: [] }
        throw error
      })
      const fresh = found.find((repo) => repo.id === id)
      if (fresh) return fresh
      hints?.repositories.delete(id)
    }
    // A missing/moved repository, new process, or expired hint falls back to fresh discovery.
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

  /** An installation's repositories by page, up to the first page that isn't full. */
  private async inInstallation(token: string, installation: number, limit: Gate) {
    const read = (page: number) => limit(() => this.page(token, installation, page))
    try {
      const first = await read(1)
      let pages = [first]
      // GitHub's count only says which pages to ask for together. The first page that isn't
      // full, or fails, is still where the walk ends, whatever came back after it.
      let end = first.found.length < PAGE ? 1 : Math.floor((first.total ?? 0) / PAGE) + 1
      let next = 2
      const failures = new Map<number, unknown>()
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, end - 1) }, async () => {
          while (next <= end) {
            const page = next++
            try {
              pages[page - 1] = await read(page)
              if (pages[page - 1].found.length < PAGE) end = Math.min(end, page)
            } catch (error) {
              failures.set(page, error)
              end = Math.min(end, page)
            }
          }
        }),
      )
      if (failures.has(end)) throw failures.get(end)
      pages = pages.slice(0, end)
      // Pages read out of order can miss a repository if the list changed meanwhile: start over.
      const ids = pages.flatMap(({ found }) => found.map((repo) => repo.id))
      if (pages.some(({ total }) => total !== first.total) || new Set(ids).size < ids.length)
        pages = []
      // One at a time: after a change, or when the count is missing or too low.
      while (!pages.length || pages[pages.length - 1].found.length === PAGE)
        pages.push(await read(pages.length + 1))
      return pages.map(({ found }) => found)
    } catch (error) {
      if (this.missing(error)) return []
      throw error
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
        repositories.slice(0, MAX_HINTS).flatMap((repo) => {
          const place = places.get(repo.id)
          return place ? [[repo.id, place] as const] : []
        }),
      ),
    })
    while (this.hints.size > MAX_ACCOUNTS) {
      const oldest = this.hints.keys().next().value
      if (oldest !== undefined) this.hints.delete(oldest)
    }
  }
}
