// Isolated process: node:fs/promises is a stand-in here.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { SavedChat } from '../../src/main/history'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

const real = { ...fs }
const folder = await real.realpath(await real.mkdtemp(join(tmpdir(), 'gui-archive-order-')))
let looks = 0
mock.module('electron', () => ({ ...ELECTRON_EXPORTS, app: { getPath: () => folder } }))
mock.module('node:fs/promises', () => ({
  ...real,
  // The disk answers the first look at the project's folder after the second.
  realpath: async (path: string) => {
    if (looks++ === 0) await sleep(100)
    return real.realpath(path)
  },
}))
const { archiveChat, listArchived } = await import('../../src/main/history')

const chat = (prompt: string) =>
  ({
    version: 1,
    id: '01234567-0123-0123-0123-0123456789ab',
    createdAt: 1,
    agentId: 'claude',
    sessionId: null,
    checkpoints: {},
    redo: null,
    turns: [
      {
        ...{ id: 'turn-1', index: 0, prompt, context: [], items: [], status: 'done', error: null },
        ...{ reverted: false, startedAt: 1, endedAt: 2, changes: null },
      },
    ],
  }) as unknown as SavedChat

try {
  const root = join(folder, 'project')
  await real.mkdir(root)
  await Promise.all([archiveChat(root, chat('Older')), archiveChat(root, chat('Newer'))])
  assert.deepEqual(
    (await listArchived(root)).map(({ prompt }) => prompt),
    ['Newer'],
  )
  console.log('Archive order passed.')
} finally {
  await real.rm(folder, { recursive: true, force: true })
}
