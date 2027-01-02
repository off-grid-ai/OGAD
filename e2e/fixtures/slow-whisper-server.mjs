#!/usr/bin/env node

// The whisper-server boundary for the voice-turn spec: it takes a few seconds, the way a real
// transcription of a short note does, so the spec can move to another chat meanwhile. Each run
// is recorded in OFFGRID_WHISPER_LOG.
import fs from 'node:fs'
import http from 'node:http'

const SAID = 'Book a table by the river for Friday'
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])

const server = http.createServer((request, response) => {
  const send = (body) => {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(body))
  }
  if (request.method !== 'POST') return send({ status: 'ok' })
  request.resume()
  request.on('end', () => {
    if (process.env.OFFGRID_WHISPER_LOG)
      fs.appendFileSync(process.env.OFFGRID_WHISPER_LOG, `transcribe ${Date.now()}\n`)
    setTimeout(
      () =>
        send({
          language: 'english',
          duration: 1.5,
          text: SAID,
          segments: [
            { id: 0, start: 0, end: 1.5, text: SAID, no_speech_prob: 0, avg_logprob: -0.1 }
          ]
        }),
      Number(process.env.OFFGRID_WHISPER_DELAY ?? 6) * 1_000
    )
  })
})

server.listen(port, '127.0.0.1')
process.on('SIGTERM', () => process.exit(0))
