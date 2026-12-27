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
