import { randomUUID } from 'node:crypto'
import { ANSWER_AFTER_MS, type NameQuestion } from '../shared/types'
import { keepAnswer, nameAnswers } from './name-answers'
import type { NameGuard, NameHolder } from './name-guard'
import { isOwn, isOwnName, type NameAnswer, nameIn, nameRefusal, type OwnNames } from './own-names'

/**
 * Where a question came up, which says what a no does and when it's no longer asked:
 * - `start`: the address the project connects to
 * - `command`: the address set with its start command, which runs either way
 * - `printed`: one the running command printed
 * - `given`: handed over by an agent outside Gui
 * - `typed`: in the address bar, by the user. Only that takes the place of a question on screen
 *   they may be about to answer: `printed` isn't asked then, the others come after it.
 */
export type AskedFor = 'start' | 'command' | 'printed' | 'given' | 'typed'

/** The user's answer; why it can't be asked; or null once nobody waits for it any more. */
export type Asked = 'own' | 'website' | { refused: string } | null

interface ProjectNamesDeps {
  /** Holds the names to this computer */
  guard: Pick<NameGuard, 'ready' | 'leads' | 'has' | 'add' | 'hold' | 'release'>
  /** Puts the question on the window's canvas, which says when it's there (`shown`); null: away */
  show(question: NameQuestion | null): void
  /** A clock in milliseconds that's never set */
  now?(): number
}

interface Question extends NameQuestion {
  from: AskedFor
  /** When it last came on screen; null until it has */
  shownAt: number | null
  settle(asked: Asked): void
  over: Promise<Asked>
}

/**
 * The names that are one open project's own app (own-names.ts), and the question about one that
 * isn't settled. Each opening of a project has its own; a canvas and a remote preview have none,
 * so no answer counts there. There are two ways to a yes, and only the window's own cards send one
 * (index.ts `onWindow`, `requireChrome`): `answer`, with the id of the question it shows, and
 * `enter`, with the address the user typed as where their app runs. A page, an agent, the project's
 * files and what its command prints can lead to the question at most.
 */
export class ProjectNames implements NameHolder {
  private question: Question | null = null
  /** An answer is being checked and kept, so a second click does nothing */
  private answering: string | null = null
  /** What each place asks about now, from before its name is looked up (`end` takes it back) */
  private readonly asked = new Map<AskedFor, string>()
  private answers: ReadonlyMap<string, NameAnswer> = new Map()
  private closed = false
  private readonly letGo: () => void
  private readonly now: () => number

  private constructor(
    private readonly root: string,
    private readonly deps: ProjectNamesDeps,
  ) {
    this.now = deps.now ?? (() => performance.now())
    this.letGo = deps.guard.hold(this)
  }

  static async open(root: string, deps: ProjectNamesDeps) {
    const names = new ProjectNames(root, deps)
    const [answers] = await Promise.all([nameAnswers(root), deps.guard.ready()])
    // Held to this computer before any of them counts, also one kept since Gui started.
    const own = [...answers].filter(([, said]) => isOwn(said))
    await Promise.all(own.map(([name, said]) => deps.guard.add(name, { vm: said === 'own-vm' })))
    names.answers = answers
    return names
  }

  /** Only while the guard holds a name: one taken back just as the project opened isn't its app. */
  readonly names: OwnNames = {
    has: (name) => !this.closed && isOwn(this.answers.get(name)) && this.deps.guard.has(name),
  }

  /** For the guard: the name is this project's, or is about to be. */
  holds(name: string) {
    return this.names.has(name) || this.answering === name
  }

  /** The user said the name in `url` is their app. */
  own(url: string | null | undefined): boolean {
    return isOwnName(url, this.names)
  }

  /** What they said of it; null when they haven't been asked. */
  said(url: string): NameAnswer | null {
    return this.answers.get(nameIn(url) ?? '') ?? null
  }

  list(): string[] {
    return [...this.answers.keys()].filter((name) => this.names.has(name))
  }

  /** The address asked about now, if any. */
  get asking(): string | null {
    return this.question?.url ?? null
  }

  /** The answer about `url`'s name: the one kept, or else the user's, once they give it. */
  async ask(url: string, from: AskedFor): Promise<Asked> {
    const name = nameIn(url)
    if (!name || this.closed) return null
    const id = randomUUID()
    this.asked.set(from, id)
    let vm = false
    for (;;) {
      const kept = this.answers.get(name)
      if (kept) return isOwn(kept) ? 'own' : kept
      const leads = await this.deps.guard.leads(url)
      const refused = nameRefusal(url, leads)
      if (this.closed || this.asked.get(from) !== id) return null
      if (refused) return { refused }
      vm = leads.to === 'here' && leads.vm === true
      if (!this.question || from === 'typed') break
      if (from === 'printed') return null
      await this.question.over
      if (this.closed || this.asked.get(from) !== id) return null
    }
    this.finish(null)
    const no = from === 'printed' || from === 'command' ? 'skip' : 'website'
    const shown: NameQuestion = { id, name, url, vm, no, seen: 0 }
    let settle: Question['settle'] = () => undefined
    const over = new Promise<Asked>((resolve) => {
      settle = resolve
    })
    this.question = { ...shown, from, shownAt: null, settle, over }
    this.deps.show(shown)
    return over
  }

  /**
   * The card with this question is on screen now; without `id`, its window has come forward, and
   * the card hears of it too.
   */
  shown(id?: string) {
    const { question } = this
    if (!question || (id === undefined ? question.shownAt === null : question.id !== id)) return
    question.shownAt = this.now()
    if (id !== undefined) return
    question.seen++
    const { name, url, vm, no, seen } = question
    this.deps.show({ id: question.id, name, url, vm, no, seen })
  }

  /**
   * The user's answer on the card, to exactly the question it showed (`id`), about the name it
   * showed. A yes counts only if the name still leads here, once whatever came from it before is
   * gone, and only for what the card said it leads to: this computer itself, or a virtual machine.
   */
  async answer(id: string, name: string, own: boolean) {
    const { question } = this
    if (!question || question.id !== id || question.name !== name || this.answering) return
    if (question.shownAt === null || this.now() - question.shownAt < ANSWER_AFTER_MS) return
    const said = !own ? 'website' : question.vm ? 'own-vm' : 'own'
    const asked = await this.take(name, question.url, said, () => this.question === question)
    if (asked && this.question === question) this.finish(asked)
  }

  /**
   * The user typed `url` on the window's own card as where their app runs, and connected: that's
   * their yes to its name, for what it leads to now. Or why it can't be their app, with nothing
   * kept; null when it has no name to ask about, or can't be settled now, so it's asked as ever.
   */
  async enter(url: string): Promise<Asked> {
    const name = nameIn(url)
    if (!name) return null
    if (this.own(url)) return 'own'
    const leads = await this.deps.guard.leads(url)
    if (this.closed || this.answering) return null
    const said = leads.to === 'here' && leads.vm ? 'own-vm' : 'own'
    return this.take(name, url, said, () => !this.closed)
  }

  /** Checks and keeps what the user `said` of a name; null once it isn't `wanted` any more. */
  private async take(
    name: string,
    url: string,
    said: NameAnswer,
    wanted: () => boolean,
  ): Promise<Asked> {
    const { guard } = this.deps
    const own = isOwn(said)
    this.answering = name
    try {
      if (own) {
        const refused = nameRefusal(url, await guard.leads(url))
        if (!wanted()) return null
        if (refused) return { refused }
        await guard.add(name, { url, by: this, vm: said === 'own-vm' })
        if (!wanted()) return null
      }
      this.answers = new Map([...this.answers, [name, said]])
      // If it can't be kept, it counts for this opening and the next one asks again.
      await keepAnswer(this.root, name, said).catch((error: unknown) =>
        console.error('[gui] couldn’t keep the answer about an address', error),
      )
      return own ? 'own' : 'website'
    } finally {
      this.answering = null
      // Not theirs after all: nothing holds it for them.
      if (own && !this.names.has(name)) void guard.release([name])
    }
  }

  /** The answer about `name` was taken back in Settings, or by setting the address anew. */
  forget(name: string) {
    this.answers = new Map([...this.answers].filter(([known]) => known !== name))
  }

  /** The question goes without an answer: nobody waits for it any more. Only one `from` there. */
  end(from?: AskedFor) {
    if (from) this.asked.delete(from)
    else this.asked.clear()
    if (this.question && (!from || this.question.from === from)) this.finish(null)
  }

  close() {
    this.end()
    this.closed = true
    this.letGo()
  }

  private finish(asked: Asked) {
    const { question } = this
    this.question = null
    if (!question) return
    this.deps.show(null)
    question.settle(asked)
  }
}
