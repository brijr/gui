import { expect, test } from 'bun:test'
import { GitHubRepositories } from './src/github-repositories'

test('installation discovery paginates with at most four concurrent repository requests', async () => {
  let active = 0
  let peak = 0
  const pages: string[] = []
  const discovery = new GitHubRepositories(async <T>(_token: string, path: string): Promise<T> => {
    pages.push(path)
    const url = new URL(path, 'https://api.github.com')
    if (url.pathname === '/user/installations') {
      const page = Number(url.searchParams.get('page'))
      return {
        installations:
          page === 1 ? Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })) : [{ id: 101 }],
      } as T
    }
    const id = Number(url.pathname.split('/')[3])
    active++
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 1))
    active--
    const page = Number(url.searchParams.get('page'))
    return {
      repositories:
        id === 1 && page === 1
          ? Array.from({ length: 100 }, (_, index) => ({
              id: index + 1,
              full_name: `first/repo-${index}`,
              private: true,
            }))
          : [{ id: id === 1 ? 1001 : id + 2000, full_name: `owner/repo-${id}`, private: true }],
    } as T
  })
  const result = await discovery.list('token', 'account')
  expect(result).toHaveLength(201)
  expect(peak).toBe(4)
  expect(active).toBe(0)
  expect(pages).toContain('/user/installations?per_page=100&page=2')
  expect(pages).toContain('/user/installations/1/repositories?per_page=100&page=2')
})

test('a discovery hint narrows requests but still checks current repository access', async () => {
  let permitted = true
  let fullName = 'owner/original'
  const paths: string[] = []
  const discovery = new GitHubRepositories(async <T>(_token: string, path: string): Promise<T> => {
    paths.push(path)
    if (path.startsWith('/user/installations?')) return { installations: [{ id: 11 }] } as T
    return { repositories: permitted ? [{ id: 1, full_name: fullName, private: true }] : [] } as T
  })
  await discovery.list('token', 'account')
  paths.length = 0
  fullName = 'owner/renamed'
  expect(await discovery.find('token', 'account', 1)).toMatchObject({ fullName })
  expect(paths).toEqual(['/user/installations/11/repositories?per_page=100&page=1'])
  permitted = false
  expect(await discovery.find('token', 'account', 1)).toBeNull()
})

test('hints never cross accounts and a removed installation falls back to fresh discovery', async () => {
  const paths: string[] = []
  let installation = 11
  const gone = new Error('Installation removed')
  const discovery = new GitHubRepositories(
    async <T>(_token: string, path: string): Promise<T> => {
      paths.push(path)
      if (path.startsWith('/user/installations?'))
        return { installations: [{ id: installation }] } as T
      if (!path.startsWith(`/user/installations/${installation}/`)) throw gone
      return { repositories: [{ id: 1, full_name: 'owner/repo', private: true }] } as T
    },
    (error) => error === gone,
  )
  await discovery.list('token', 'first')
  paths.length = 0
  expect(await discovery.find('token', 'second', 1)).toMatchObject({ id: 1 })
  expect(paths[0]).toBe('/user/installations?per_page=100&page=1')
  installation = 22
  expect(await discovery.find('new-token', 'first', 1)).toMatchObject({ installationId: 22 })
})

test('provider failures drain in-flight discovery and cannot become authorization hints', async () => {
  const refused = new Error('Provider unavailable')
  let active = 0
  let fail = true
  const discovery = new GitHubRepositories(async <T>(_token: string, path: string): Promise<T> => {
    if (path.startsWith('/user/installations?'))
      return { installations: [{ id: 11 }, { id: 22 }] } as T
    active++
    try {
      await new Promise((resolve) => setTimeout(resolve, 2))
      if (fail) throw refused
      return { repositories: [] } as T
    } finally {
      active--
    }
  })
  await expect(discovery.list('token', 'account')).rejects.toBe(refused)
  expect(active).toBe(0)
  fail = false
  expect(await discovery.find('token', 'account', 1)).toBeNull()
})

test('find proves the user can see a repository, not push to it', async () => {
  // A read-only member still finds the repository, so its credential must be read only.
  const discovery = new GitHubRepositories(async <T>(_token: string, path: string): Promise<T> => {
    if (path.startsWith('/user/installations?')) return { installations: [{ id: 11 }] } as T
    return {
      repositories: [
        {
          id: 1,
          full_name: 'org/repo',
          private: true,
          permissions: { admin: false, push: false, pull: true },
        },
      ],
    } as T
  })
  expect(await discovery.find('token', 'account', 1)).toEqual({
    id: 1,
    fullName: 'org/repo',
    private: true,
    installationId: 11,
  })
})

/** A made-up GitHub: each installation's repositories in order, and every page asked for. */
function gitHub(installations: Record<number, number[]>) {
  const state = {
    installations,
    calls: [] as string[],
    peak: 0,
    active: 0,
    count: (n: number): number | undefined => n,
    /** Runs just before a page is read; what it throws is GitHub's answer. */
    before: (_installation: number, _page: number): void => {},
    name: (id: number) => `owner/repo-${String(id).padStart(6, '0')}`,
  }
  const discovery = new GitHubRepositories(
    async <T>(_token: string, path: string): Promise<T> => {
      state.peak = Math.max(state.peak, ++state.active)
      try {
        const url = new URL(path, 'https://api.github.com')
        const page = Number(url.searchParams.get('page'))
        const id = Number(url.pathname.split('/')[3])
        state.calls.push(id ? `${id}:${page}` : `installations:${page}`)
        if (!id)
          return {
            installations: Object.keys(state.installations).map((key) => ({ id: +key })),
          } as T
        // Later pages answer first, so the result can't lean on the order answers arrive in.
        await new Promise((resolve) => setTimeout(resolve, 3 * (5 - (page % 5))))
        state.before(id, page)
        const all = state.installations[id]
        if (!all) throw gone
        const repositories = all
          .slice((page - 1) * 100, page * 100)
          .map((repo) => ({ id: repo, full_name: state.name(repo), private: true }))
        const total_count = state.count(all.length)
        return { total_count, repositories } as T
      } finally {
        state.active--
      }
    },
    (error) => error === gone,
  )
  return Object.assign(state, { discovery })
}
const gone = new Error('Not found')
const ids = (n: number, from = 1) => Array.from({ length: n }, (_, i) => from + i)
const found = (repositories: { id: number }[]) => repositories.map(({ id }) => id)

test('a large installation is read three pages at a time, once each, in the same order', async () => {
  const hub = gitHub({ 11: ids(1050).reverse() })
  expect(found(await hub.discovery.list('token', 'account'))).toEqual(ids(1050))
  expect(hub.calls.toSorted()).toEqual(
    ['installations:1', ...ids(11).map((page) => `11:${page}`)].toSorted(),
  )
  expect(hub.peak).toBe(3)
})

test('several large installations never add up to more than four requests at once', async () => {
  for (const installations of [2, 3, 4, 7]) {
    const hub = gitHub(
      Object.fromEntries(ids(installations).map((id) => [id, ids(450 + id * 100, id * 10_000)])),
    )
    await hub.discovery.list('token', 'account')
    expect(hub.peak).toBeLessThanOrEqual(4)
    expect(new Set(hub.calls).size).toBe(hub.calls.length)
  }
})

test('up to 100 repositories, the requests and their order are the ones made without a count', async () => {
  for (const size of [0, 30, 99, 100]) {
    const pages = size < 100 ? ['11:1'] : ['11:1', '11:2']
    for (const count of [(n: number) => n, () => undefined]) {
      const hub = gitHub({ 11: ids(size) })
      hub.count = count
      expect(await hub.discovery.list('token', 'account')).toHaveLength(size)
      expect(hub.calls).toEqual(['installations:1', ...pages])
      expect(hub.peak).toBe(1)
      hub.calls.length = 0
      if (size) await hub.discovery.find('token', 'account', 1)
      expect(hub.calls).toEqual(size ? ['11:1'] : [])
    }
  }
})

test('no account makes more requests than walking its pages one by one', async () => {
  for (const size of [101, 200, 300, 399, 1000]) {
    const hub = gitHub({ 11: ids(size) })
    expect(await hub.discovery.list('token', 'account')).toHaveLength(size)
    expect(hub.calls).toHaveLength(1 + Math.floor(size / 100) + 1)
  }
})

test('a count that is missing, too low, or too high changes no result', async () => {
  for (const count of [undefined, 0, 120, 5000]) {
    const hub = gitHub({ 11: ids(350), 22: ids(350, 1001), 33: ids(350, 2001) })
    hub.count = () => count
    expect(found(await hub.discovery.list('token', 'account'))).toEqual([
      ...ids(350),
      ...ids(350, 1001),
      ...ids(350, 2001),
    ])
    // Too high: two requests for nothing at most, for the whole listing.
    expect(hub.calls.length).toBeLessThanOrEqual(1 + 3 * 4 + 2)
  }
  // It may count what this user can't see: one page that isn't full is still one request.
  const hub = gitHub({ 11: ids(30) })
  hub.count = () => 5000
  expect(await hub.discovery.list('token', 'account')).toHaveLength(30)
  expect(hub.calls).toEqual(['installations:1', '11:1'])
})

test('a list that changes while it is read loses nothing, for two more requests at most', async () => {
  // One added at the front between reading page 3 and page 2: repository 200 is on neither.
  for (const removed of [0, 1]) {
    const hub = gitHub({ 11: ids(650) })
    let changed = false
    hub.before = (_id, page) => {
      if (page !== 2 || changed) return
      changed = true
      // With one removed from the end as well, the count alone doesn't show it.
      hub.installations[11] = [9999, ...ids(650 - removed)]
    }
    const result = found(await hub.discovery.list('token', 'account'))
    // The new one is on a page already read, as it would be when reading in turn.
    expect(result).toEqual(ids(650 - removed))
    expect(hub.calls.length).toBeLessThanOrEqual(1 + 7 + 2)
    // From there on, one page at a time.
    expect(hub.calls.slice(-4)).toEqual(['11:4', '11:5', '11:6', '11:7'])
  }
})

test('an error on a later page fails the listing, and no more pages are asked for', async () => {
  const limited = new Error('Rate limited')
  const hub = gitHub({ 11: ids(5000) })
  hub.before = (_id, page) => {
    if (page === 6) throw limited
  }
  await expect(hub.discovery.list('token', 'account')).rejects.toBe(limited)
  expect(hub.active).toBe(0)
  // Pages 5, 6 and 7 were asked for together; nothing is asked for after the refusal.
  expect(hub.calls.toSorted()).toEqual(
    ['installations:1', ...ids(7).map((page) => `11:${page}`)].toSorted(),
  )
  // Nothing half-read is kept: the next look starts from the installations.
  hub.before = () => {}
  hub.calls.length = 0
  expect(await hub.discovery.find('token', 'account', 1)).toMatchObject({ id: 1 })
  expect(hub.calls[0]).toBe('installations:1')
})

test('the earliest page that fails decides, as when pages were read in turn', async () => {
  const limited = new Error('Rate limited')
  const hub = gitHub({ 11: ids(600), 22: ids(3, 5001) })
  const fail = (missing: number, refused: number) => {
    hub.before = (id, page) => {
      if (id === 11 && page === missing) throw gone
      if (id === 11 && page === refused) throw limited
    }
  }
  // An installation removed part way through has nothing; the others stay.
  fail(3, 4)
  expect(found(await hub.discovery.list('token', 'account'))).toEqual([5001, 5002, 5003])
  fail(4, 3)
  await expect(hub.discovery.list('token', 'account')).rejects.toBe(limited)
})

test('choosing a listed repository reads the one page it was on, every time', async () => {
  const hub = gitHub({ 11: ids(1000), 22: ids(250, 5001) })
  await hub.discovery.list('token', 'account')
  for (const [id, page] of [
    [1, '11:1'],
    [1000, '11:10'],
    [1000, '11:10'],
    [5250, '22:3'],
  ] as const) {
    hub.calls.length = 0
    expect(await hub.discovery.find('token', 'account', id)).toMatchObject({ id })
    expect(hub.calls).toEqual([page])
  }
  hub.name = () => 'new-owner/renamed'
  expect(await hub.discovery.find('token', 'account', 1000)).toMatchObject({
    fullName: 'new-owner/renamed',
    installationId: 11,
  })
})

test('a listed repository the user or the app can no longer reach is refused', async () => {
  const listed = async () => {
    const hub = gitHub({ 11: ids(1000), 22: ids(3, 5001) })
    await hub.discovery.list('token', 'account')
    hub.calls.length = 0
    return hub
  }
  // The user was removed from it, or the app was: GitHub leaves it out of the list.
  let hub = await listed()
  hub.installations[11] = ids(999)
  expect(await hub.discovery.find('token', 'account', 1000)).toBeNull()
  expect(await hub.discovery.find('token', 'account', 1000)).toBeNull()
  // The installation is suspended or removed: it leaves the user's list, and its own is a 404.
  hub = await listed()
  delete hub.installations[11]
  expect(await hub.discovery.find('token', 'account', 1000)).toBeNull()
  // Refused (single sign-on, rate limits) is an error, never the earlier answer.
  hub = await listed()
  const refused = new Error('Forbidden')
  hub.before = () => {
    throw refused
  }
  await expect(hub.discovery.find('token', 'account', 1000)).rejects.toBe(refused)
  expect(hub.calls).toEqual(['11:10'])
  // Never listed for this user.
  hub = await listed()
  expect(await hub.discovery.find('token', 'account', 7777)).toBeNull()
})

test('a listed repository that moved is found where it is now', async () => {
  const hub = gitHub({ 11: ids(1000), 22: ids(3, 5001) })
  await hub.discovery.list('token', 'account')
  // Another page, as repositories before it went away.
  hub.installations[11] = ids(850, 151)
  expect(await hub.discovery.find('token', 'account', 1000)).toMatchObject({ installationId: 11 })
  // Transferred to an owner with an installation of its own.
  hub.installations = { 11: ids(849, 151), 22: [...ids(3, 5001), 1000] }
  expect(await hub.discovery.find('token', 'account', 1000)).toMatchObject({ installationId: 22 })
})

test('a repository that moved within its owner costs one request more than reading in turn', async () => {
  const hub = gitHub({ 11: ids(1000) })
  await hub.discovery.list('token', 'account')
  hub.calls.length = 0
  hub.installations[11] = ids(850, 151)
  expect(await hub.discovery.find('token', 'account', 1000)).toMatchObject({ id: 1000 })
  expect(hub.calls).toEqual(['11:10', ...ids(9).map((page) => `11:${page}`)])
})

test('no remembered place, right, old, or made up, changes who gets a repository', async () => {
  // Two people who can each see part of the same installations, asked for with their own tokens.
  const sees: Record<string, Record<number, number[]>> = {
    ann: { 11: ids(250), 22: ids(150, 1001) },
    ben: { 11: ids(120, 101), 33: ids(5, 2001) },
  }
  let calls = 0
  const read = async <T>(token: string, path: string): Promise<T> => {
    calls++
    const url = new URL(path, 'https://api.github.com')
    const from = (Number(url.searchParams.get('page')) - 1) * 100
    const id = Number(url.pathname.split('/')[3])
    if (!id)
      return { installations: Object.keys(sees[token]).map((key) => ({ id: Number(key) })) } as T
    const all = sees[token][id]
    if (!all) throw gone
    return {
      total_count: all.length,
      repositories: all
        .slice(from, from + 100)
        .map((repo) => ({ id: repo, full_name: `owner/${repo}`, private: true })),
    } as T
  }
  const repositories = [1, 100, 101, 201, 220, 221, 250, 1001, 1150, 2001, 7777]
  for (const token of ['ann', 'ben'])
    for (const repo of repositories) {
      const allowed = Object.entries(sees[token]).find(([, all]) => all.includes(repo))
      for (const installation of [11, 22, 33, 44])
        for (const page of [1, 2, 3, 99]) {
          const service = new GitHubRepositories(read, (error) => error === gone)
          // The service keeps places in its own memory; nobody can send one. Plant it there.
          const planted = { until: Date.now() + 60_000, repositories: new Map() }
          planted.repositories.set(repo, { installation, page })
          Reflect.get(service, 'hints').set('account', planted)
          calls = 0
          const answer = await service.find(token, 'account', repo)
          expect(answer?.installationId).toBe(allowed && Number(allowed[0]))
          // Its page, then at most the installation and the full listing, as before.
          expect(calls).toBeLessThanOrEqual(1 + 3 + 1 + 5)
        }
    }
  // The other person's own listing, remembered under the very same key.
  const service = new GitHubRepositories(read, (error) => error === gone)
  await service.list('ann', 'account')
  expect(await service.find('ben', 'account', 250)).toBeNull()
  expect(await service.find('ben', 'account', 201)).toMatchObject({ id: 201 })
})
