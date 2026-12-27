import { expect, mock, test } from 'bun:test'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

// Isolated process, run by tests/startup.test.ts: it's as recordings.ts loads that Gui says what
// a page may do with its clips.

const schemes = new Map<string, unknown>()
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  protocol: {
    registerSchemesAsPrivileged: (all: { scheme: string; privileges: unknown }[]) => {
      for (const { scheme, privileges } of all) schemes.set(scheme, privileges)
    },
  },
}))
await import('../../src/main/recordings')

// The chat's player asks for the clip and its captions with CORS, as a page of another scheme.
test('a clip with captions can play in the chat', () => {
  expect(schemes.get('gui-recording')).toMatchObject({ stream: true, corsEnabled: true })
})
