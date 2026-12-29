import type { Nodes, Root } from 'mdast'
import { attention } from 'micromark-core-commonmark'
import type { Code, Construct, Effects, State } from 'micromark-util-types'
import remarkGfm from 'remark-gfm'
import type { Processor } from 'unified'

/** What a reply's Markdown means, for both parsers: GitHub's rules, and where they misread people. */
export function remarkReply(this: Processor) {
  // "5~10px and 12~16px" crosses nothing out. ~~This~~ still does.
  remarkGfm.call(this, { singleTilde: false })
  const { micromarkExtensions = [], fromMarkdownExtensions = [] } = this.data()
  for (const { text = {} } of micromarkExtensions.flat()) {
    for (const [code, constructs] of Object.entries(text)) {
      text[code] = [constructs ?? []]
        .flat()
        .map((construct) =>
          /^(protocol|www)Autolink$/.test(construct.name ?? '')
            ? endingAddress(construct)
            : construct,
        )
    }
  }
  micromarkExtensions.push({ text: { 42: bold } })
  fromMarkdownExtensions.push({ transforms: [endAddresses] })
}

/**
 * Chinese, Japanese and Korean marks that end a phrase or enclose one, so never belong to an address.
 * Others can be in one: ja.wikipedia.org/wiki/スター・ウォーズ
 */
const CJK_MARK = /[、。〈-】〔-〟！＂＇（），．：；？［］｛-､“”]/
/** An address up to where its host is whole; in the group, a port. */
const HOST =
  /^(?:https?:\/\/)?(?:localhost|\d+(?:\.\d+){3}|(?!www\.[^.]*$)[^/?#:]*\.[a-z]{2,}|[^/?#:]+(:\d*))$/i
/** bücher.example.de: a letter that goes on with the name it's in. */
const LATIN = /[\p{Script=Latin}\p{M}]/u

/**
 * Whether a bare address is over before `next`. Chinese, Japanese and others put no space after
 * one: "http://localhost:3000，然后", "http://localhost:3000を開く". Letters like these can be in a
 * path or a host's name, though, as in http://例え.jp/日本語
 */
function isOver(address: string, next: string) {
  if (next <= '\x7f') return false
  if (CJK_MARK.test(next)) return true
  // A host has at most 253 characters. Longer is a path, not worth reading again for each letter.
  const host = address.length < 300 && HOST.exec(address)
  return !!host && (host[1] !== undefined || !LATIN.test(next))
}

/**
 * The parser's own rule for a bare address, told that the text ends where the address does. So it
 * leaves out a trailing full stop as always, and what follows is read as Markdown.
 */
function endingAddress(address: Construct): Construct {
  return {
    ...address,
    tokenize(effects, ok, nok) {
      const start = this.now()
      let code: Code = null
      let left = false
      // Whoever goes on from here gets the real character, not the end it was told of.
      const real =
        (to: State, leaves = false): State =>
        () => {
          left ||= leaves
          return to(code)
        }
      const part =
        (use: Effects['attempt']): Effects['attempt'] =>
        (construct, ok, nok) => {
          const { tokenize } = construct as Construct
          return use(
            {
              ...(construct as Construct),
              tokenize(_, ok, nok) {
                return tokenize.call(this, inner, real(ok), real(nok))
              },
            },
            ok,
            nok,
          )
        }
      const inner = { ...effects, attempt: part(effects.attempt), check: part(effects.check) }
      const step =
        (state: State): State =>
        (next) => {
          code = next
          const over =
            next !== null &&
            next > 0x7f &&
            isOver(this.sliceSerialize({ start, end: this.now() }), String.fromCharCode(next))
          const after = state(over ? null : next)
          return left || !after ? after : step(after)
        }
      return step(address.tokenize.call(this, inner, real(ok, true), real(nok, true)))
    },
  }
}

/** The same for an address the parser only finds afterwards, as in "（www.example.com）". */
function endAddresses(parent: Root | Nodes) {
  if (!('children' in parent)) return
  const children: Nodes[] = parent.children
  for (let index = 0; index < children.length; index++) {
    const node = children[index]
    const [label] = node.type === 'link' && !node.position ? node.children : []
    if (node.type !== 'link' || label?.type !== 'text') {
      endAddresses(node)
      continue
    }
    const { value } = label
    const end = [...value.matchAll(/[^\0-\x7f]/g)].find((at) =>
      isOver(value.slice(0, at.index), at[0]),
    )
    if (!end) continue
    const rest = value.slice(end.index)
    label.value = value.slice(0, end.index)
    node.url = node.url.slice(0, -rest.length)
    children.splice(index + 1, 0, { type: 'text', value: rest })
  }
}

/** Letters of languages without spaces between words, and Korean's, where endings follow at once. */
const UNSPACED =
  /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]/u
/** Not / and *, or "src/**和lib/**里" would be bold. */
const MARK = /[^/*\P{P}]|\p{S}/u

/**
 * `**` beside a mark counts only with a space or another mark on its far side, which "**注意：**这"
 * doesn't have, nor "使用**`npm`**安装". There a letter that needs no space before it is enough. Not
 * for a single *, which is as often a file pattern or a multiplication: "所有*.ts、*.js".
 */
const bold: Construct = {
  ...attention,
  tokenize(effects, ok, nok) {
    const before = String.fromCharCode(this.previous ?? 32)
    return attention.tokenize.call(
      this,
      effects,
      (code) => {
        const [, run] = this.events[this.events.length - 1]
        const after = String.fromCharCode(code ?? 32)
        if (run.end.offset - run.start.offset > 1) {
          if (UNSPACED.test(before) && MARK.test(after)) run._open = true
          if (MARK.test(before) && UNSPACED.test(after)) run._close = true
        }
        return ok(code)
      },
      nok,
    )
  },
}
