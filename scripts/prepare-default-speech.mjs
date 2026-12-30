#!/usr/bin/env node
// Fetches the two voices every installer carries, so the app can speak before anything is downloaded. They are kept
// the way the app keeps the voices it downloads (src/main/executorch-voice-folders.ts), in build/speech-assets.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { executorchVoiceFiles } from '@offgrid/speech'

const VOICES = ['af_heart', 'bf_emma']
const folder = path.resolve('build/speech-assets')
const index = path.join(folder, 'index.json')

fs.mkdirSync(folder, { recursive: true })
const seed = process.env.OFFGRID_SPEECH_SEED_CACHE
if (seed) fs.cpSync(seed, folder, { recursive: true, force: false })
const kept = fs.existsSync(index) ? JSON.parse(fs.readFileSync(index, 'utf8')) : {}

for (const { part, url } of VOICES.flatMap(executorchVoiceFiles)) {
  const place = createHash('sha256').update(url).digest('hex').slice(0, 12)
  const name = `${part}-${place}-${path.basename(new URL(url).pathname)}`
  const file = path.join(folder, name)
  const bytes = fs.statSync(file, { throwIfNoEntry: false })?.size
  if (bytes && kept[name]?.url === url && kept[name].bytes === bytes) continue
  const reply = await fetch(url)
  if (!reply.ok) throw new Error(`${url} answered ${reply.status}`)
  await pipeline(Readable.fromWeb(reply.body), fs.createWriteStream(`${file}.part`))
  const got = fs.statSync(`${file}.part`).size
  const promised = Number(reply.headers.get('content-length'))
  if (!got || (promised && got !== promised)) throw new Error(`${url} did not arrive whole`)
  fs.renameSync(`${file}.part`, file)
  kept[name] = { url, bytes: got, etag: reply.headers.get('etag') ?? '' }
  fs.writeFileSync(index, JSON.stringify(kept, null, 2))
  console.log(`[speech-assets] ${name} ${got} bytes`)
}
console.log(`[speech-assets] ${VOICES.join(', ')} ready`)
