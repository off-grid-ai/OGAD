// @vitest-environment node
/**
 * Models make up paths. Asked for a story, a small one asked to read "~/memory", and the chat then sat
 * waiting for the person to allow a folder that was never there. Real files, real settings, real tools;
 * only the person's answer is supplied.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/og-missing-path-${process.pid}-${Date.now()}`
  process.env.HOME = dir
  process.env.USERPROFILE = dir
  return dir
})
vi.mock('electron', () => ({
  app: { getPath: () => `${home}/app-data`, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: { handle: () => {}, on: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
  shell: {}
}))

import { WorkspaceToolExtension } from '../tools/workspaceToolExtension'

type Asked = { kind: string; shown?: string }
async function run(
  tool: string,
  args: Record<string, unknown>
): Promise<{ text: string; asked: Asked[] }> {
  const asked: Asked[] = []
  const files = new WorkspaceToolExtension(() => {
    throw new Error('reading never needs the action queue')
  })
  const result = await files.execute(tool, args, {
    askUser: async (question: Asked) => {
      asked.push(question)
      return { choice: 'deny' }
    }
  } as never)
  return { text: typeof result === 'string' ? result : result.text, asked }
}

beforeAll(() => {
  fs.mkdirSync(path.join(home, 'app-data'), { recursive: true })
  fs.mkdirSync(path.join(home, 'Letters'))
  fs.writeFileSync(path.join(home, 'Letters', 'rent.txt'), 'Rent is due on the first.')
})
afterAll(() => fs.rmSync(home, { recursive: true, force: true }))

describe('a path the model made up', () => {
  it.each([
    ['read_file', { path: '~/memory' }],
    ['read_file', { path: '~/none yet' }],
    ['list_folder', { path: '~/memory/stories' }],
    ['find_files', { path: '~/memory', pattern: '*.txt' }],
    ['search_text', { path: '~/memory', query: 'river' }]
  ])('%s %j is answered without asking the person', async (tool, args) => {
    const { text, asked } = await run(tool, args)
    expect(asked).toEqual([])
    expect(text).toMatch(/There is no ~\/(memory|none yet)/)
  })
})

describe('a path that is there', () => {
  it.each([
    ['read_file', { path: '~/Letters/rent.txt' }],
    ['list_folder', { path: '~/Letters' }]
  ])('%s %j still asks first, and a No keeps it closed', async (tool, args) => {
    const { text, asked } = await run(tool, args)
    expect(asked).toEqual([expect.objectContaining({ kind: 'folder', shown: '~/Letters' })])
    expect(text).not.toContain('Rent is due')
  })

  it.skipIf(process.platform === 'win32' || os.userInfo().uid === 0)(
    'asks for a folder the system will not let the app look into',
    async () => {
      const locked = path.join(home, 'Locked')
      fs.mkdirSync(path.join(locked, 'inside'), { recursive: true })
      fs.chmodSync(locked, 0o000)
      try {
        expect((await run('list_folder', { path: '~/Locked/inside' })).asked).toHaveLength(1)
      } finally {
        fs.chmodSync(locked, 0o700)
      }
    }
  )
})

it('writing a new file still asks, because a new file is not there yet', async () => {
  const { asked } = await run('write_file', { path: '~/Letters/new.txt', content: 'Hello' })
  expect(asked).toHaveLength(1)
})
