import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  server: {
    watch: {
      // On a Mac, files written moments ago, as each test's copy just was, count as changed once
      // more up to four seconds after Vite starts. For these it restarts or reloads the page, in
      // the middle of the test. (An app whose server restarts has tests of its own:
      // restarting-app.ts.)
      ignored: ['**/vite.config.ts', '**/tsconfig.json', '**/index.html', '**/src/main.tsx'],
    },
  },
})
