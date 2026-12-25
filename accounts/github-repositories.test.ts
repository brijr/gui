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
    /** Runs just before a page is read; what it throws is GitHub's answer. */
    before: (_installation: number, _page: number): void => {},
    name: (id: number) => `owner/repo-${String(id).padStart(6, '0')}`,
  }
  const discovery = new GitHubRepositories(
    async <T>(_token: string, path: string): Promise<T> => {
      const url = new URL(path, 'https://api.github.com')
      const page = Number(url.searchParams.get('page'))
      const id = Number(url.pathname.split('/')[3])
      state.calls.push(id ? `${id}:${page}` : `installations:${page}`)
      if (!id)
        return {
          installations: Object.keys(state.installations).map((key) => ({ id: +key })),
        } as T
      state.before(id, page)
      const all = state.installations[id]
      if (!all) throw gone
      return {
        repositories: all
          .slice((page - 1) * 100, page * 100)
          .map((repo) => ({ id: repo, full_name: state.name(repo), private: true })),
      } as T
    },
    (error) => error === gone,
  )
  return Object.assign(state, { discovery })
}
const gone = new Error('Not found')
const ids = (n: number, from = 1) => Array.from({ length: n }, (_, i) => from + i)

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
  // Listing still reads every page in turn.
  expect(hub.calls).toEqual(['installations:1', ...ids(11).map((page) => `11:${page}`)])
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
