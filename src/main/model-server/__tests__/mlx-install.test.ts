import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { installMlx } from '../mlx-install'
import type { LemonadeHost } from '../lemonade-host'

/** The API over the network: it fetches only while it may, as lemond does, and keeps what it was asked. */
async function api(stream: string): Promise<{
  host: LemonadeHost
  mayFetch: () => boolean
  asked: unknown[]
  works: { installed: boolean }
}> {
  let fetching = false
  const asked: unknown[] = []
  const works = { installed: false }
  server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const body = JSON.parse(raw) as { offline: boolean; no_fetch_executables: boolean }
    if (req.headers.authorization !== 'Bearer key') return res.writeHead(401).end()
    if (req.url === '/internal/set') fetching = !body.offline && !body.no_fetch_executables
    else {
      asked.push(body)
      if (fetching && !stream.includes('error')) works.installed = true
      res.write(stream)
    }
    return res.end()
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const host = { url: `http://127.0.0.1:${port}`, key: 'key', ours: {}, recipes: {} }
  return { host, mayFetch: () => fetching, asked, works }
}
let server: http.Server | undefined
afterEach(() => server?.close())

describe('installing MLX', () => {
  it('lets the API fetch only while it installs', async () => {
    const { host, mayFetch, asked, works } = await api('event: complete\ndata: {"percent":100}\n\n')
    await installMlx(host, () => works.installed)
    expect(asked).toMatchObject([{ recipe: 'mlx', backend: 'metal' }])
    expect(mayFetch()).toBe(false)
  })

  it("gives the API's reason when it fails, and stops it fetching again", async () => {
    const { host, mayFetch, works } = await api(
      'event: progress\ndata: {"percent":5}\n\nevent: error\ndata: {"error":"No space left"}\n\n'
    )
    await expect(installMlx(host, () => works.installed)).rejects.toThrow('No space left')
    expect(mayFetch()).toBe(false)
  })

  it('never calls it installed on the word of the reply alone', async () => {
    const { host } = await api('event: complete\ndata: {}\n\n')
    await expect(installMlx(host, () => false)).rejects.toThrow('MLX did not install.')
  })
})
