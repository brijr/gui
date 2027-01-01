import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ChatPanel } from './chat/chat-panel'
import { watchPresses } from './chat/second-press'
import { watchErrors } from './lib/crash-reports'
import { ErrorBoundary, windowFallback } from './lib/error-boundary'
import './styles.css'
import './lib/appearance'

watchErrors()
watchPresses()
const root = document.getElementById('root')
if (!root) throw new Error('Missing #root')
createRoot(root).render(
  <StrictMode>
    <ErrorBoundary fallback={windowFallback}>
      <ChatPanel />
    </ErrorBoundary>
  </StrictMode>,
)
