import type { Nodes } from 'hast'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { cutTexts } from '../lib/long-text'
import { remarkBoundTables } from './markdown-tables'

const plugins = [remarkGfm, remarkBoundTables]

function cutAll(node: Nodes) {
  if (!('children' in node)) return
  cutTexts(node)
  node.children.forEach(cutAll)
}
const rehypePlugins = [() => cutAll]

/** Load the synchronous parser only when a completed message needs it. */
export default function SmallMarkdown({
  text,
  components,
}: {
  text: string
  components: Components
}) {
  return (
    <ReactMarkdown remarkPlugins={plugins} rehypePlugins={rehypePlugins} components={components}>
      {text}
    </ReactMarkdown>
  )
}
