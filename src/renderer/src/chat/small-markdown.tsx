import type { Nodes } from 'hast'
import ReactMarkdown, { type Components } from 'react-markdown'
import { cutTexts } from '../lib/long-text'
import { type Direction, setDirections } from '../lib/text-direction'
import { remarkReply } from './markdown-rules'
import { remarkBoundTables } from './markdown-tables'

const plugins = [remarkReply, remarkBoundTables]

function cutAll(node: Nodes) {
  if (!('children' in node)) return
  cutTexts(node)
  node.children.forEach(cutAll)
}
const rehypePlugins = (before: Direction) => [
  () => (tree: Nodes) => {
    cutAll(tree)
    setDirections(tree, before)
  },
]

/** Load the synchronous parser only when a completed message needs it. */
export default function SmallMarkdown({
  text,
  components,
  before = 'ltr',
}: {
  text: string
  components: Components
  before?: Direction
}) {
  return (
    <ReactMarkdown
      remarkPlugins={plugins}
      rehypePlugins={rehypePlugins(before)}
      components={components}
    >
      {text}
    </ReactMarkdown>
  )
}
