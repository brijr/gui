import { expect, test } from 'bun:test'
import { Problems } from '../src/main/problems'

const ofLines = (...lines: string[]) => {
  const problems = new Problems()
  for (const line of lines) problems.addServerLine(line)
  const messages = problems.list().map((problem) => problem.message)
  problems.dispose()
  return messages
}

test('a package manager saying that the app was ended is no error of the app’s', () => {
  expect(
    ofLines(
      'error: script "dev" exited with code 143',
      'error Command failed with exit code 143.',
      ' ELIFECYCLE  Command failed.',
      'npm error code ELIFECYCLE',
      'Found 0 errors. Watching for file changes.',
    ),
  ).toEqual([])
})

test('what the app itself gets wrong is one, until a good build', () => {
  const error = 'Error: Failed to resolve import "./missing" from "src/App.tsx"'
  expect(ofLines(error, error, '    at load (src/App.tsx:1)')).toEqual([error])
  expect(ofLines(error, '9:41:07 AM [vite] hmr update /src/App.tsx')).toEqual([])
})

test('an error in the browser that the dev server logs too is one error, the browser’s', () => {
  const problems = new Problems()
  problems.addServerLine(
    '9:41:07 AM [vite] (client) [Unhandled error] TypeError: x is not a function',
  )
  problems.addConsole('error', 'Uncaught TypeError: x is not a function', 'src/App.tsx:3')
  problems.addConsole('error', 'Uncaught RangeError: too far', 'src/App.tsx:9')
  expect(problems.list().map(({ source, message }) => [source, message.split('\n')[0]])).toEqual([
    ['console', 'Uncaught TypeError: x is not a function'],
    ['console', 'Uncaught RangeError: too far'],
  ])
  problems.dispose()
})

test('a hot update that changed the page is told from everything else the console says', () => {
  const problems = new Problems()
  const says = (message: string) => problems.addConsole('info', message, '')
  expect(says('[vite] hot updated: /src/App.tsx')).toBe(true)
  expect(says('[Fast Refresh] rebuilding')).toBe(false)
  expect(says('[Fast Refresh] done in 120ms')).toBe(true)
  expect(says('hello')).toBe(false)
  problems.dispose()
})
