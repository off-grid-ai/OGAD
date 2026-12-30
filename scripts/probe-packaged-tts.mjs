#!/usr/bin/env node
// Speaks one sentence with what an installer carries and nothing else: its OGAI-E engines and its first voice.
// usage: node scripts/probe-packaged-tts.mjs [<path-to.app> | <resources folder>]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Ogai } from '@ogai/sdk'
import { serve } from 'ogai-e'

const given = path.resolve(process.argv[2] ?? 'dist/linux-unpacked/resources')
const resources = given.endsWith('.app') ? path.join(given, 'Contents', 'Resources') : given
const engineDir = path.join(resources, 'ogai-e')
const voices = path.join(resources, 'speech-assets')
for (const file of [
  path.join(engineDir, 'bin', 'executorch-speech', 'executorch-speech'),
  path.join(voices, 'index.json')
])
  if (!fs.existsSync(file)) {
    console.error(`[tts-probe] missing from the installer: ${path.relative(resources, file)}`)
    process.exit(1)
  }

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-tts-probe-'))
let server
try {
  server = await serve({ engineDir, home, port: 0, vllm: 'off', log: () => {} })
  const ai = new Ogai({ baseURL: server.url })
  await ai.pull('first-voice', {
    recipe: 'executorch',
    labels: ['tts'],
    checkpoints: { main: voices }
  })
  const { audio } = await ai.speak('Off Grid AI speech is ready.', {
    model: 'first-voice',
    voice: 'af_heart'
  })
  const wav = Buffer.from(audio)
  const rate = wav.readUInt32LE(24)
  const seconds = (wav.length - 44) / 2 / rate
  // OGAI-E refuses silence, so what came back was heard.
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || rate !== 24_000 || seconds < 0.5)
    throw new Error(`invalid speech: ${wav.length} bytes at ${rate} Hz`)
  console.log(`[tts-probe] spoke ${seconds.toFixed(1)} s at ${rate} Hz`)
} catch (error) {
  console.error(`[tts-probe] the packaged voice does not speak: ${error.message}`)
  process.exitCode = 1
} finally {
  await server?.stop()
  fs.rmSync(home, { recursive: true, force: true })
}
