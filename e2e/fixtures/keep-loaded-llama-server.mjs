#!/usr/bin/env node

// The keep-loaded spec's only fake: the native llama-server executable. OGAI-E starts one for each
// model it keeps, so each answers as the model file it was started with, and says with what settings.

import http from 'node:http'
import path from 'node:path'

const args = process.argv.slice(2)
const flag = (...names) => {
  const at = args.findIndex((arg) => names.includes(arg))
  return at >= 0 ? args[at + 1] : undefined
}
const port = Number(flag('--port') ?? 8439)
const file = path.basename(flag('-m', '--model') ?? '')

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const send = (response, status, body) => {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

const server = http.createServer((request, response) => {
  request.resume()
  request.on('end', () => {
    if (request.method === 'GET' && request.url === '/health')
      return send(response, 200, { status: 'ok' })
    if (request.method === 'GET' && request.url === '/v1/models')
      return send(response, 200, { data: [{ id: 'active-model' }] })
    if (request.method === 'POST' && request.url === '/v1/chat/completions') {
      const content = `kept ${file} threads=${flag('-t', '--threads')} poll=${flag('--poll')}`
      return send(response, 200, {
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      })
    }
    response.writeHead(404)
    response.end()
  })
})

server.listen(port, '127.0.0.1')
const stop = () => server.close(() => process.exit(0))
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
