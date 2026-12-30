import { expect, mock, test } from 'bun:test'
import * as react from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ProjectInfo, ProjectSetup, WindowState } from '../../src/shared/types'

// Run by tests/enter-address.test.ts in a process of its own: the renderer's modules keep the
// stand-in page they were loaded with.
//
// Someone who starts their app themselves (Docker, a virtual machine, Herd) can say so on the first
// card a project shows, whatever Gui would start there.

// The renderer's modules look at the page as they load; provide a minimal stand-in.
const matchMedia = () => ({ matches: false, addEventListener: () => undefined })
Object.assign(globalThis, {
  window: {
    // Whatever the modules listen to as they load, nothing comes.
    gui: new Proxy(
      { getSymbols: () => Promise.resolve({}) },
      { get: (known, name) => Reflect.get(known, name) ?? (() => () => undefined) },
    ),
    matchMedia,
    addEventListener: () => undefined,
  },
  document: { addEventListener: () => undefined, documentElement: { style: {} } },
  matchMedia,
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
})
// It's drawn once, as it is now: nothing it follows says what a server would draw.
mock.module('react', () => ({
  ...react,
  useSyncExternalStore: (_: unknown, now: () => unknown) => now(),
}))
const { Canvas } = await import('../../src/renderer/src/app/canvas')

const dev = { devCommand: 'npm run dev', devScript: 'vite', appDir: null, custom: null }
const none = { devCommand: null, devScript: null, appDir: null, custom: null }
const consent = (action: 'start' | 'install' | 'trust', changed = false) => ({
  consent: { id: '1', action, changed, details: [{ text: 'npm run dev', script: true }] },
})

/** The card's words, tags apart, and its buttons. */
function card(project: Partial<ProjectInfo>, setup: Partial<ProjectSetup> | null) {
  const state = {
    project: { root: '/work/site', name: 'site', ...project },
    remote: null,
    board: null,
    nameQuestion: null,
    setup: setup && { apps: null, dependencies: 'ok', env: null, ...setup },
    devServer: { status: 'idle', alreadyRunning: null, attached: false, url: null },
    drawer: { open: false, tab: 'server' },
    preview: { target: 'web', device: {}, visible: false, error: null, url: null, still: null },
    viewportPresets: [],
  } as unknown as WindowState
  const html = renderToStaticMarkup(<Canvas state={state} />)
  const text = (part: string) => part.replace(/<[^>]+>/g, '').trim()
  return [...html.matchAll(/<button.*?<\/button>/g)].map(([button]) => text(button))
}

test('Enter address is next to Start, wherever a project’s first card offers a start', () => {
  expect(card(dev, consent('start')).slice(0, 2)).toEqual(['Start dev server', 'Enter address'])
  expect(card(dev, consent('install')).slice(0, 2)).toEqual(['Install and start', 'Enter address'])
  expect(card(none, null).slice(0, 2)).toEqual(['Open chat', 'Enter address'])
  const laravel = card({ ...none, offer: 'php artisan serve' } as Partial<ProjectInfo>, null)
  expect(laravel).toEqual(['Start dev server', 'Enter address', 'Change'])
  const apps = [
    { dir: 'apps/web', name: 'web' },
    { dir: 'apps/docs', name: 'docs' },
  ] as unknown as ProjectSetup['apps']
  expect(card(none, { apps }).at(-1)).toBe('Enter address')
})

test('and not where the project is only trusted, or Gui has started it before', () => {
  expect(card(none, consent('trust'))).toEqual(['Continue'])
  expect(card(dev, consent('start', true))).not.toContain('Enter address')
  const custom = { command: 'make dev', dir: null, url: null }
  expect(card({ ...dev, custom }, consent('start'))).not.toContain('Enter address')
})
