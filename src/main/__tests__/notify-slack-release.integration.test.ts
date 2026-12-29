/**
 * scripts/notify-slack-release.mjs, the post every release makes.
 *
 * Release notes are GitHub markdown and Slack's are not, so a `[words](url)` link reaches Slack as
 * `<url|words>`, which Slack shows as a link. Notes too long for one post are cut between lines, so a
 * link is never cut in half.
 *
 * The real script runs against a local server that stands in for Slack's webhook (the network boundary).
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..')
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'notify-slack-release.mjs')

/** Posts these notes and gives back the text Slack was sent for them. */
async function posted(notes: string): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-notes-'))
  const file = path.join(dir, 'notes.md')
  fs.writeFileSync(file, notes)
  let body = ''
  const server = http.createServer((req, res) => {
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => res.end('ok'))
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  try {
    const env = {
      PATH: process.env.PATH,
      SLACK_WEBHOOK_URL: `http://127.0.0.1:${port}/`,
      NOTES_FILE: file,
      PRODUCT: 'App',
      VERSION: '1.0.0'
    }
    await new Promise((resolve) => {
      spawn(process.execPath, [SCRIPT], { env }).on('close', resolve)
    })
  } finally {
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return JSON.parse(body).blocks[1].text.text
}

it('a link in the notes is a link in Slack, also when its address holds an &', async () => {
  const text = await posted(
    "[Watch what's new (2 min)](https://example.com/film.mp4)\n\n- Tell us on [Slack](https://example.com/join?a=1&b=2)"
  )
  expect(text).toBe(
    "<https://example.com/film.mp4|Watch what's new (2 min)>\n\n• Tell us on <https://example.com/join?a=1&amp;b=2|Slack>"
  )
})

it('long notes are cut between lines, never inside a link', async () => {
  const line =
    '- One more change, read about it [here](https://example.com/a-page-with-a-long-address)'
  const text = await posted(Array(60).fill(line).join('\n'))
  const lines = text.split('\n')
  expect(lines.pop()).toBe('…')
  expect(new Set(lines)).toEqual(
    new Set([
      '• One more change, read about it <https://example.com/a-page-with-a-long-address|here>'
    ])
  )
})

it('one line too long for a post is still cut to fit', async () => {
  expect((await posted('a'.repeat(4000))).length).toBeLessThan(3000)
})
