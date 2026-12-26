import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cloneFailure, cloneRepo, parseRepo } from '../src/main/clone'
import { folderTaken } from '../src/main/half-copy'
import { createProject } from '../src/main/new-project'

const root = mkdtempSync(join(tmpdir(), 'gui-clone-words-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const repo = parseRepo('ada-park/old-site')
if (!repo) throw new Error('owner/repo should parse')

/** The first line the Clone form shows, and git's line it keeps behind Details. */
function said(stderr: string) {
  const [words, ...git] = cloneFailure(repo as NonNullable<typeof repo>, stderr, '').split('\n')
  return { words, git: git.join('\n') }
}

describe('what the Clone form says when a clone fails', () => {
  test('a parsed repository keeps the name the user knows it by', () => {
    expect(parseRepo('https://github.com/ada-park/old-site.git')?.fullName).toBe(
      'ada-park/old-site',
    )
    expect(parseRepo('git@github.com:ada-park/old-site.git')?.fullName).toBe('ada-park/old-site')
  })

  test('not found, or private without access: the name to check, and how to allow it', () => {
    const notFound = said(
      "Cloning into 'old-site'...\nremote: Repository not found.\nfatal: repository 'https://github.com/ada-park/old-site.git/' not found\n",
    )
    expect(notFound.words).toBe(
      'Gui can’t see ada-park/old-site. Check the name. If it’s private, connect GitHub and allow it there.',
    )
    expect(notFound.git).toBe("repository 'https://github.com/ada-park/old-site.git/' not found")
    for (const stderr of [
      "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      "fatal: unable to access 'https://github.com/ada-park/old-site.git/': The requested URL returned error: 403",
      'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.',
      'ERROR: Repository not found.\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.',
    ])
      expect(said(stderr).words).toStartWith('Gui can’t see ada-park/old-site.')
    // git's fatal line, not the hint it ends with
    expect(
      said(
        'ERROR: Repository not found.\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.',
      ).git,
    ).toBe('Could not read from remote repository.')
  })

  test('no connection: GitHub isn’t answering', () => {
    for (const stderr of [
      "fatal: unable to access 'https://github.com/ada-park/old-site.git/': Could not resolve host: github.com",
      "fatal: unable to access 'https://github.com/ada-park/old-site.git/': Failed to connect to github.com port 443 after 75003 ms: Couldn't connect to server",
      'ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known\nfatal: Could not read from remote repository.',
    ])
      expect(said(stderr).words).toBe('GitHub isn’t answering. Check your connection.')
  })

  test('the folder is there: what to do about it, for a clone and a new project alike', async () => {
    expect(
      said("fatal: destination path 'old-site' already exists and is not an empty directory.")
        .words,
    ).toBe(folderTaken('old-site'))
    expect(folderTaken('old-site')).toBe(
      'There’s already a folder named old-site there. Move it, or pick another place.',
    )
    mkdirSync(join(root, 'old-site'))
    const { signal } = new AbortController()
    await expect(cloneRepo(repo, root, signal)).rejects.toThrow(folderTaken('old-site'))
    mkdirSync(join(root, 'my-app'))
    await expect(createProject('my-app', root, 'blank')).rejects.toThrow(folderTaken('my-app'))
  })

  test('anything else: couldn’t clone, and git’s own line', () => {
    expect(
      said('error: RPC failed; curl 92 HTTP/2 stream 5 was not closed cleanly\nfatal: early EOF'),
    ).toEqual({
      words: 'Couldn’t clone old-site.',
      git: 'early EOF',
    })
    // git said nothing: what the process said instead
    expect(cloneFailure(repo, '', 'Command failed: git clone')).toBe(
      'Couldn’t clone old-site.\nCommand failed: git clone',
    )
  })
})
