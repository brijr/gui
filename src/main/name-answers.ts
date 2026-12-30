import { isOwn, type NameAnswer } from './own-names'
import { canonical, isStrings, rootStore } from './root-store'

/**
 * What the user said of names such as myapp.test (own-names.ts), kept for each project by its
 * real path.
 */

type Answers = Record<string, NameAnswer>

const isAnswers = (value: unknown): value is Answers =>
  isStrings(value) && Object.values(value).every((said) => isOwn(said) || said === 'website')

/** By project root, in Gui's data: a project can't bring answers of its own. */
const { load, update } = rootStore('own-names.json', isAnswers)

export async function nameAnswers(root: string): Promise<ReadonlyMap<string, NameAnswer>> {
  const saved = await load()
  const path = await canonical(root)
  return new Map(Object.hasOwn(saved, path) ? Object.entries(saved[path] ?? {}) : [])
}

/** Every answer kept, for Settings, and whether the name led to a virtual machine then (`vm`). */
export async function listNames(): Promise<
  { root: string; name: string; own: boolean; vm: boolean }[]
> {
  return Object.entries(await load()).flatMap(([root, answers]) =>
    Object.entries(answers).map(([name, said]) => ({
      root,
      name,
      own: isOwn(said),
      vm: said === 'own-vm',
    })),
  )
}

/** Keeps the user's answer for this project; null forgets it, so Gui asks again. */
export async function keepAnswer(root: string, name: string, answer: NameAnswer | null) {
  if (!answer) {
    await takeBack(root, name)
    return
  }
  const path = await canonical(root)
  await update((saved) => ({ ...saved, [path]: { ...saved[path], [name]: answer } }))
}

/**
 * What was said of `name`, or of every name, goes for the project listed at `root`. A folder moved
 * away and linked back is still listed where it was, so its answers go there and at its real path.
 * Gives the projects and names whose answers went, for those that are open.
 */
export async function takeBack(root: string, name?: string) {
  const roots = [...new Set([root, await canonical(root)])]
  const names = new Set<string>()
  await update((saved) => {
    const next = { ...saved }
    for (const at of roots) {
      if (!Object.hasOwn(saved, at)) continue
      const answers = Object.entries(saved[at] ?? {})
      const left = name === undefined ? [] : answers.filter(([known]) => known !== name)
      for (const [known] of answers) if (name === undefined || known === name) names.add(known)
      if (left.length > 0) next[at] = Object.fromEntries(left)
      else delete next[at]
    }
    return names.size > 0 ? next : saved
  })
  return { roots, names: [...names] }
}

/**
 * Those of `tabs` with the project at one of `roots` open: by the path it was opened at, or by
 * where that leads now, as a folder can be moved and linked back while it's open.
 */
export async function openAt<Tab extends { projectRoot: string | null }>(
  roots: string[],
  tabs: Iterable<Tab>,
): Promise<Tab[]> {
  const found = await Promise.all(
    [...tabs].map(async (tab) => {
      const at = tab.projectRoot
      const here = at !== null && (roots.includes(at) || roots.includes(await canonical(at)))
      // Not if it went on to another project meanwhile.
      return here && tab.projectRoot === at ? [tab] : []
    }),
  )
  return found.flat()
}
