// A text typed over after another file's save has moved the page's code in their script: where it lands, and that Undo brings
// every file back. Both versions run it; main is the one that writes into the next line.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from '@playwright/test'
import { electronExecutable, sleep, waitFor } from './helpers/env'
import type { FixtureCopy } from './helpers/fixtures'
import { launchGui } from './helpers/session'

const BASE = realpathSync(process.env.PROJECTS ?? '.')
const say = (o: object) => console.log(`UNDOWRONG ${JSON.stringify(o)}`)
const AGENT = `const fs=require('node:fs');const w=(m)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');require('node:readline').createInterface({input:process.stdin}).on('line',(l)=>{const{id,method,params}=JSON.parse(l);if(method==='initialize')w({id,result:{protocolVersion:params.protocolVersion,agentCapabilities:{},authMethods:[]}});else if(method==='session/new')w({id,result:{sessionId:'s'}});else if(method==='session/prompt'){fs.appendFileSync(process.argv[2],JSON.stringify(params.prompt)+'\\n');w({id,result:{stopReason:'end_turn'}})}else if(id!==undefined&&method!==undefined)w({id,error:{code:-32601,message:'no'}})})`
const line = (n: number) => `      <p id="n${n}" className="p-4">Open</p>\n`
const page = () => `'use client'\nimport { Part } from './_ui/part'\n\nexport default function Page() {\n  return (\n    <main>\n${[1, 2, 3, 4, 5].map(line).join('')}      <Part />\n    </main>\n  )\n}\n`
const part = (more: number) => `'use client'\nexport function Part() {\n  return (\n    <div>\n${Array.from({ length: 1 + more }, (_, i) => line(20 + i)).join('')}    </div>\n  )\n}\n`

test('undo of a text in a neighbour’s line', async ({}, testInfo) => {
  test.setTimeout(5 * 60000)
  const root = join(BASE, 'next-client'), files = ['app/page.tsx', 'app/_ui/part.tsx'], first = readFileSync(join(root, files[0]), 'utf8')
  const put = (file: string, text: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text) }
  put(files[0], page()); put(files[1], part(0))
  const base = realpathSync(mkdtempSync(join(BASE, '..', 'w-'))), userData = join(base, 'user-data'); mkdirSync(userData)
  const log = join(base, 'prompts.ndjson'), script = join(base, 'agent.cjs'); writeFileSync(script, AGENT); writeFileSync(log, '')
  writeFileSync(join(userData, 'agents.json'), JSON.stringify({ Stand: { command: electronExecutable(), args: [script, log], env: { ELECTRON_RUN_AS_NODE: '1' } } }))
  const s = await launchGui({ spec: { name: 'next-client' }, base, root, userData } as unknown as FixtureCopy, { fixture: 'vite', trusted: false }, testInfo)
  try {
    await s.declineConsentDialogs(); await s.agreeOnCard()
    await waitFor(async () => (await s.state()).preview.visible && (await (await s.previewPage()).$('#n20').catch(() => null)), 'the page', { timeout: 120000 })
    await s.chrome.evaluate(() => window.gui.checkAgents()); const id = (await waitFor(async () => (await s.state()).agents.find((a) => /Stand/.test(a.id)), 'stand-in', { timeout: 20000 })).id
    await s.chrome.evaluate((x) => window.gui.setAgent(x), id)
    for (const [round, more] of [1, 2, 0].entries()) {
      await sleep(3000); await s.chrome.evaluate(() => window.gui.reload()); await sleep(5000)
      put(files[1], part(more)); await sleep(1500)
      const was = files.map((f) => readFileSync(join(root, f), 'utf8')), turns = (await s.chatSnapshot()).turns.length, to = `Typed ${round}`
      await s.editText('#n3'); const p = await s.previewPage(); await p.keyboard.type(to); await p.keyboard.press('Enter')
      const turn = await waitFor(async () => (await s.chatSnapshot()).turns[turns], 'the edit to go anywhere', { timeout: 30000 }).catch(() => null)
      await sleep(1500)
      const now = files.map((f) => readFileSync(join(root, f), 'utf8')), at = now[0].split('\n').find((l) => l.includes(to)) ?? now[1].split('\n').find((l) => l.includes(to)) ?? ''
      if (!turn?.editedFile) { say({ round, how: 'agent', untouched: now.join() === was.join(), told: readFileSync(log, 'utf8').includes(to) }); await sleep(2500); continue }
      await s.expandChat(); await s.chat.locator('[data-direct-edit]').last().getByRole('button', { name: 'Undo' }).click({ timeout: 8000 })
      const back = await waitFor(() => files.map((f) => readFileSync(join(root, f), 'utf8')).join() === was.join(), 'undo', { timeout: 15000 }).catch(() => false)
      say({ round, how: 'written', in: /id="(\w+)"/.exec(at)?.[1], RIGHT: /id="n3"/.test(at), undoneAll: back }); await sleep(1500)
    }
  } catch (e) { say({ FAIL: String((e as Error)?.message ?? e).slice(0, 400) }) } finally { await s.close().catch(() => undefined); put(files[0], first) }
})
