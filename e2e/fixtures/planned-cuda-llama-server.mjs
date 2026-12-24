#!/usr/bin/env node

// The planned-backend journey's only fake: the native llama-server boundary on a Linux NVIDIA box.
// Installed twice. In llama-cuda/ it is a CUDA build that will not start: it lists no device and
// exits 1, as a broken CUDA build does. In llama/ it is the Vulkan build: it lists Vulkan0, reports
// its load on Vulkan0 like a real engine, and answers chat. Everything that decides the plan, the
// probe result, the launch ladder and the reply label is production code.

import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const brokenCuda = path.basename(path.dirname(fileURLToPath(import.meta.url))) === 'llama-cuda'

if (brokenCuda) {
  process.stderr.write('ggml_cuda_init: failed to initialize CUDA: unknown error\n')
  process.exit(1)
}

if (args.includes('--list-devices')) {
  process.stdout.write('Available devices:\n  Vulkan0: NVIDIA GPU (98304 MiB, 97000 MiB free)\n')
  process.exit(0)
}

const portFlag = Math.max(args.indexOf('--port'), args.indexOf('-p'))
const port = portFlag >= 0 ? Number(args[portFlag + 1]) : 8439
const cpuOnly = args.includes('--device') && args[args.indexOf('--device') + 1] === 'none'

// The load log the app reads to name the backend.
if (cpuOnly) {
  process.stderr.write('load_tensors: CPU model buffer size = 120.00 MiB\n')
} else {
  process.stderr.write('load_tensors: offloaded 28/28 layers to GPU\n')
  process.stderr.write('load_tensors: Vulkan0 model buffer size = 120.00 MiB\n')
}

const delta = (payload) => `data: ${JSON.stringify({ choices: [{ delta: payload }] })}\n\n`

http
  .createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ status: 'ok' }))
      return
    }
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ data: [{ id: 'planned-cuda-model' }] }))
      return
    }
    if (request.method !== 'POST' || !String(request.url).includes('/chat/completions')) {
      response.writeHead(404)
      response.end()
      return
    }
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      let payload = {}
      try {
        payload = JSON.parse(body)
      } catch {
        /* answer the default */
      }
      const user = [...(payload.messages ?? [])].reverse().find((m) => m.role === 'user')
      const content = user?.content
      const question =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.map((part) => part?.text ?? '').join('')
            : ''
      const text = question.startsWith('Plan check') ? 'Answered on Vulkan.' : 'Okay.'
      if (payload.stream === false) {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            choices: [
              { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }
            ]
          })
        )
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      response.write(delta({ content: text }))
      response.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`
      )
      response.write('data: [DONE]\n\n')
      response.end()
    })
  })
  .listen(port, '127.0.0.1')
