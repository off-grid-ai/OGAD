// The real electron-updater asks a real server for updates, from two profiles that never met.
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { HttpExecutor } from 'builder-util-runtime'
import { AppImageUpdater, type AppUpdater } from 'electron-updater'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { forgetInstallId, sendNoInstallId } from '../update-install-id'

class NodeExecutor extends HttpExecutor<http.ClientRequest> {
  createRequest(
    options: http.RequestOptions,
    callback: (response: http.IncomingMessage) => void
  ): http.ClientRequest {
    return http.request(options, callback)
  }
}

const roots: string[] = []
let server: http.Server
let asked: http.IncomingHttpHeaders[]

beforeEach(async () => {
  asked = []
  server = http.createServer((req, res) => {
    asked.push(req.headers)
    res.end('version: 9.9.9\nfiles:\n  - url: app.AppImage\n    sha512: eA==\n    size: 1\n')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function profile(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ogad-update-id-'))
  roots.push(root)
  return root
}

function updaterFor(userDataPath: string): AppUpdater {
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const updater = new AppImageUpdater(null, {
    version: '0.0.1',
    name: 'app',
    isPackaged: true,
    appUpdateConfigPath: path.join(userDataPath, 'app-update.yml'),
    userDataPath,
    baseCachePath: userDataPath,
    whenReady: () => Promise.resolve(),
    relaunch: () => {},
    quit: () => {},
    onQuit: () => {}
  } as never)
  Object.assign(updater, { httpExecutor: new NodeExecutor(), logger: null, autoDownload: false })
  updater.forceDevUpdateConfig = true // It only checks when it runs from an AppImage.
  updater.setFeedURL({ provider: 'generic', url })
  return updater
}

describe('what an update check says about the install', () => {
  it('is the same from every install, and nothing is kept', async () => {
    const profiles = [profile(), profile()]
    for (const userData of profiles) {
      const updater = updaterFor(userData)
      sendNoInstallId(updater)
      expect((await updater.checkForUpdates())?.updateInfo.version).toBe('9.9.9')
      expect(fs.existsSync(path.join(userData, '.updaterId'))).toBe(false)
    }
    expect(asked).toHaveLength(2)
    expect(asked[0]).toEqual(asked[1])
    expect(asked[0]?.['x-user-staging-id']).toBe('00000000-0000-0000-0000-000000000000')
  })

  it('would tell installs apart without it, so this test sees what the library sends', async () => {
    for (const userData of [profile(), profile()]) await updaterFor(userData).checkForUpdates()
    const [first, second] = asked.map((headers) => headers['x-user-staging-id'])
    expect(first).toMatch(/^[0-9a-f-]{36}$/)
    expect(second).not.toBe(first)
  })

  it('goes from a profile an earlier version used, and nothing else does', () => {
    const userData = profile()
    fs.writeFileSync(path.join(userData, '.updaterId'), 'an id')
    fs.writeFileSync(path.join(userData, 'settings.json'), '{}')
    forgetInstallId(userData)
    forgetInstallId(userData)
    expect(fs.readdirSync(userData)).toEqual(['settings.json'])
  })
})
