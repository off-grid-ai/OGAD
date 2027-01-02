#!/usr/bin/env node
// stable-diffusion.cpp's server, which OGAI-E starts for a picture model. Only this program is a stand-in: queueing,
// stopping, saving and showing a picture run as shipped.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
if (args.includes('--list-devices')) {
  console.log('Vulkan0\tTest card\nCPU\tTest processor')
  process.exit(0)
}
const logPath = process.env.APP093_IMAGE_RUNTIME_LOG
const audit = (event, { prompt, size }) => {
  if (logPath)
    fs.appendFileSync(logPath, `${JSON.stringify({ event, pid: process.pid, prompt, size })}\n`)
}

// A real, checksum-valid PNG with two colours (green over grey): OGAI-E takes a one-colour frame as a failed render.
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAGAAAABACAIAAABqVuVZAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAbklEQVR42u3QMQ0AAAjAMCRgGVm4QgIO+Em6TEEju3wcCAABAgQIECBAgAwIECBAgAABAmRAgAABAgQIECADAgQIECBAj4FGZ4AAAQIECBAgQIAECBAgQIAAAQIkQIAAAQIECBAgAQIECBAgQI9bVj464CPtAU8AAAAASUVORK5CYII='

const STEPS = 4
const STEP_MS = 350
// Held so that the UI can queue behind a picture, and stop it.
const HELD_MS = {
  'Hold this image for Send Now APP093': 30_000,
  'Finish this image after reopen APP093': 10_000
}
const jobs = []

function start({ prompt, width, height }) {
  const job = { prompt, size: `${width}x${height}`, step: 0, state: 'generating' }
  audit('start', job)
  const next = () => {
    if (job.state !== 'generating') return
    if (job.step === STEPS) {
      job.state = 'completed'
      audit('complete', job)
      return
    }
    job.step += 1
    audit(`progress:${job.step}`, job)
    setTimeout(next, STEP_MS)
  }
  // A spec about Stop holds every picture: it ends only when it is stopped.
  if (!process.env.OFFGRID_E2E_HOLD_PICTURES) setTimeout(next, (HELD_MS[prompt] ?? 0) + STEP_MS)
  return jobs.push(job) - 1
}

function look({ state, step }) {
  if (state === 'cancelled')
    return { status: state, error: { code: state, message: 'job cancelled by client' } }
  if (state === 'completed')
    return { status: state, result: { images: [{ index: 0, b64_json: png }] } }
  return { status: state, progress: { stage: 'sampling', completed: step, total: STEPS } }
}

http
  .createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const say = (status, value) =>
        response
          .writeHead(status, { 'content-type': 'application/json' })
          .end(JSON.stringify(value))
      if (request.url === '/sdcpp/v1/img_gen')
        return say(202, { id: String(start(JSON.parse(raw))), status: 'queued' })
      const [, id, cancel] = /^\/sdcpp\/v1\/jobs\/(\d+)(\/cancel)?$/.exec(request.url) ?? []
      if (!id) return say(200, {})
      const job = jobs[id]
      if (cancel && job.state === 'generating') {
        job.state = 'cancelled'
        audit('cancelled', job)
      }
      say(200, { id, ...look(job) })
    })
  })
  .listen(Number(args[args.indexOf('--listen-port') + 1]), '127.0.0.1')
