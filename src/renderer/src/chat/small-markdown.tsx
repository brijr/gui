import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { remarkBoundTables } from './markdown-tables'

const plugins = [remarkGfm, remarkBoundTables]

/** Load the synchronous parser only when a completed message needs it. */
export default function SmallMarkdown({
  text,
  components,
}: {
  text: string
  components: Components
}) {
  return (
    <ReactMarkdown remarkPlugins={plugins} components={components}>
      {text}
    </ReactMarkdown>
  )
}
