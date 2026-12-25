import { afterAll, expect, test } from 'bun:test'

// The renderer's modules reach for `window.gui` as they load; provide a minimal stand-in.
const realWindow = globalThis.window
globalThis.window = {
  gui: { getSymbols: () => Promise.resolve({}) },
} as unknown as Window & typeof globalThis
afterAll(() => {
  globalThis.window = realWindow
})

const { setupPieces } = await import('../src/renderer/src/settings/outside-agents-section')

// Settings → Connect shows the setup for other agents in a box that wraps only between these
// pieces: never inside an address, between a flag and its value, or before a quoted value.
test('a command keeps each address whole and each flag with its value', () => {
  expect(
    setupPieces(
      'claude mcp add --transport http gui https://ada-mbp.tail3f2a1c.ts.net:29417/mcp --header "Authorization: Bearer abc"',
    ),
  ).toEqual([
    'claude',
    'mcp',
    'add',
    '--transport http',
    'gui',
    'https://ada-mbp.tail3f2a1c.ts.net:29417/mcp',
    '--header "Authorization: Bearer abc"',
  ])
})

test('a flag written with = stands alone', () => {
  expect(setupPieces('tailscale serve --bg --https=29417 http://127.0.0.1:29417')).toEqual([
    'tailscale',
    'serve',
    '--bg',
    '--https=29417',
    'http://127.0.0.1:29417',
  ])
})

test('a config line keeps = and a closing brace with what comes before them', () => {
  expect(setupPieces('http_headers = { Authorization = "Bearer abc" }')).toEqual([
    'http_headers = {',
    'Authorization = "Bearer abc" }',
  ])
})

test('a JSON line keeps its indent, and its value with its key', () => {
  expect(setupPieces('    "url": "http://127.0.0.1:29417/mcp",')).toEqual([
    '    "url": "http://127.0.0.1:29417/mcp",',
  ])
  expect(setupPieces('')).toEqual([])
})
