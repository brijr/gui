import remarkGfm from 'remark-gfm'
import type { Processor } from 'unified'

/** What a reply's Markdown means, for both parsers: GitHub's rules, and where they misread people. */
export function remarkReply(this: Processor) {
  // "5~10px and 12~16px" crosses nothing out. ~~This~~ still does.
  remarkGfm.call(this, { singleTilde: false })
}
