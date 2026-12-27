import { expect, test } from 'bun:test'
import { isNoPage, isUse, StandInPage } from '../src/main/stand-in-page'

const API = 'http://localhost:4000/'
const JSON_TYPE = 'application/json; charset=utf-8'

function shown(status: number, type: string) {
  const page = new StandInPage()
  page.opened(API)
  page.answered(API, status, type)
  return page
}

test('JSON, text and a 404 are no page; anything that may be the app is', () => {
  expect(isNoPage(200, JSON_TYPE)).toBe(true)
  expect(isNoPage(404, JSON_TYPE)).toBe(true)
  expect(isNoPage(200, 'text/plain')).toBe(true)
  expect(isNoPage(404, 'text/html; charset=utf-8')).toBe(true)
  expect(isNoPage(200, 'text/html')).toBe(false)
  // An app that's broken, one still starting, one with a password, one Chromium has to guess at.
  expect(isNoPage(500, 'text/html')).toBe(false)
  expect(isNoPage(500, 'text/plain')).toBe(false)
  expect(isNoPage(503, 'text/html')).toBe(false)
  expect(isNoPage(401, 'text/plain')).toBe(false)
  expect(isNoPage(403, JSON_TYPE)).toBe(false)
  expect(isNoPage(200, '')).toBe(false)
})

test('an API nobody has touched makes way for the app', () => {
  expect(shown(200, JSON_TYPE).mayGo(API)).toBe(true)
  expect(shown(404, 'text/html').mayGo(API)).toBe(true)
  // Nothing of it is on screen yet, or it couldn't be shown.
  const page = new StandInPage()
  page.opened(API)
  expect(page.mayGo(null)).toBe(true)
})

test('nothing else does', () => {
  // The address had a page after all: its docs, where `/` answers with JSON.
  expect(shown(200, 'text/html').mayGo(API)).toBe(false)
  // It went somewhere by itself, or came from a service worker.
  const users = shown(200, JSON_TYPE)
  users.answered(`${API}users`, 200, JSON_TYPE)
  expect(users.mayGo(`${API}users`)).toBe(false)
  expect(users.mayGo(API)).toBe(false)
  const unheard = new StandInPage()
  unheard.opened(API)
  expect(unheard.mayGo(API)).toBe(false)
  // Nor does a page Gui didn't open by itself.
  const theirs = new StandInPage()
  theirs.answered(API, 200, JSON_TYPE)
  expect(theirs.mayGo(API)).toBe(false)
  expect(theirs.mayGo(null)).toBe(false)
})

test('used once, it stays, whatever it answers later', () => {
  const page = shown(200, JSON_TYPE)
  page.used()
  page.answered(API, 200, JSON_TYPE)
  expect(page.mayGo(API)).toBe(false)
  expect(page.mayGo(null)).toBe(false)
  // Until Gui opens one by itself again: the next start.
  page.opened(API)
  expect(page.mayGo(API)).toBe(true)
})

test('a click, a key and a scroll are use; a pointer passing over is not', () => {
  for (const type of ['mouseDown', 'keyDown', 'rawKeyDown', 'mouseWheel', 'gestureScrollBegin'])
    expect(isUse(type)).toBe(true)
  for (const type of ['mouseMove', 'mouseEnter', 'mouseLeave', 'mouseUp', 'keyUp'])
    expect(isUse(type)).toBe(false)
})
