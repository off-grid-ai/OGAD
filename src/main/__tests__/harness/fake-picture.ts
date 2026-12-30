import fs from 'node:fs'
import path from 'node:path'
import { installOgaiEngines } from './fake-ogai-engines'

/**
 * What a fake image engine writes, for every test that stands in for the bundled sd-cli or sd-server.
 *
 * OGAI-E takes a one-colour frame as a failed run: it is what a numerically broken
 * graph decodes to. So a fake engine that means "it worked" must write a real picture, with more than
 * one colour, and a test that means "the engine produced nothing" writes the blank one.
 */

/** A rendered picture: 2x1, two colours. */
export const PICTURE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGM4ISf34cMHAAtlA9VqFBqkAAAAAElFTkSuQmCC'

/** A blank frame: 8x8, one colour, as a failed GPU graph writes it. */
export const BLANK_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAD0lEQVR4nGP4jwMwDC0JALoev0Ewkwr8AAAAAElFTkSuQmCC'

/** What is in every clip the fake engine makes. */
export const CLIP_TEXT = 'synthetic clip'

/** What the fake picture engine writes for each picture it is asked for. */
export interface FakePictureJob {
  /** `end` is a finished picture; one that was stopped or failed has none. */
  event: 'start' | 'end'
  /** Its folder among the engines: `sd`, `sd-cpu`, `sd-cuda`. */
  engine: string
  /** The flags the engine was started with. */
  args: string[]
  /** The request, as OGAI-E sends it to stable-diffusion.cpp's server. */
  body: {
    prompt: string
    negative_prompt?: string
    seed: number
    /** A clip has these. */
    video_frames?: number
    fps?: number
    width: number
    height: number
    ref_images?: string[]
    init_image?: string
    sample_params: { sample_steps: number; flow_shift?: number; guidance?: { txt_cfg: number } }
  }
}

/**
 * Put a stand-in for stable-diffusion.cpp's `sd-server` in `<binDir>/<folder>`, with OGAI-E's engine folder among the
 * app's resources, as an installed app has. It keeps each job's flags and request in `log`, one JSON line each. `draws` is the source of a function of a `FakePictureJob`; it answers with
 * `{ picture, after, error }`: the PNG as base64, how many milliseconds it takes, or why it fails.
 */
export function installFakePainter(
  binDir: string,
  {
    log,
    folder = 'sd',
    draws = '() => ({})',
    resources = path.join(binDir, 'resources')
  }: { log?: string; folder?: string; draws?: string; resources?: string } = {}
): string {
  const program = path.join(binDir, folder, 'sd-server')
  fs.mkdirSync(path.dirname(program), { recursive: true })
  installOgaiEngines(path.join(resources, 'ogai-e'), binDir)
  process.env.OFFGRID_RESOURCE_DIR = resources
  fs.writeFileSync(
    program,
    `#!${process.execPath}
const fs = require('node:fs')
const http = require('node:http')
const args = process.argv.slice(2)
// As the real one lists them: the graphics card its build is for, then the processor.
if (args.includes('--list-devices')) {
  console.log('${folder === 'sd-cpu' ? '' : `${folder === 'sd-cuda' ? 'CUDA' : 'Vulkan'}0\\tTest card\\n`}CPU\\tTest processor')
  process.exit(0)
}
const draws = ${draws}
const jobs = []
const log = (event, { body }) => ${log ? `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ event, engine: ${JSON.stringify(folder)}, args, body }) + '\\n')` : 'undefined'}
// A clip: one step each time it is looked at, then its decoding, with a look at it all the way.
const film = (job) => {
  const { body, after = 0, error, began, stopped, looks } = job
  const total = body.sample_params.sample_steps
  const preview = body.preview ? { preview: { step: Math.min(looks, total), total_steps: total, b64_json: '${PICTURE_PNG_BASE64}' } } : {}
  if (stopped) return { status: 'cancelled', error: { code: 'cancelled', message: 'job cancelled by client' } }
  if (error) return { status: 'failed', error: { code: 'generation_failed', message: error } }
  if (Date.now() - began < after) return { status: 'generating', progress: { stage: 'sampling', completed: 0, total } }
  if (looks <= total) return { status: 'generating', progress: { stage: 'sampling', completed: looks, total }, ...preview }
  if (looks === total + 1) return { status: 'generating', progress: { stage: 'vae_decode' }, ...preview }
  log('end', job)
  return { status: 'completed', result: { mime_type: 'video/x-msvideo', b64_json: Buffer.from('${CLIP_TEXT}').toString('base64') } }
}
const look = (job) => {
  if (job.clip) return film(job)
  const { body, picture = '${PICTURE_PNG_BASE64}', after = 0, error, began, stopped, looks } = job
  if (stopped) return { status: 'cancelled', error: { code: 'cancelled', message: 'job cancelled by client' } }
  if (looks === 1 || Date.now() - began < after)
    return {
      status: 'generating',
      progress: { stage: 'sampling', completed: 1, total: body.sample_params.sample_steps },
      ...(body.preview ? { preview: { step: 1, total_steps: body.sample_params.sample_steps, b64_json: picture } } : {})
    }
  if (error) return { status: 'failed', error: { code: 'generation_failed', message: error } }
  log('end', job)
  return { status: 'completed', result: { images: [{ index: 0, b64_json: picture }] } }
}
http
  .createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk)).on('end', () => {
      const say = (status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
      const [, id, cancel] = /^\\/sdcpp\\/v1\\/jobs\\/(\\d+)(\\/cancel)?$/.exec(req.url) ?? []
      if (/^\\/sdcpp\\/v1\\/(img|vid)_gen$/.test(req.url)) {
        const body = JSON.parse(raw)
        const job = { body, clip: req.url.endsWith('vid_gen'), began: Date.now(), looks: 0, ...draws({ args, body }) }
        log('start', job)
        jobs.push(job)
        return say(202, { id: String(jobs.length - 1), status: 'queued' })
      }
      if (!id) return say(200, {})
      const job = jobs[id]
      if (cancel) job.stopped = true
      job.looks++
      say(200, { id, ...look(job) })
    })
  })
  .listen(Number(args[args.indexOf('--listen-port') + 1]), '127.0.0.1')
`,
    { mode: 0o755 }
  )
  return program
}

/** How a fake camera behaves: as it should, never done, failing on the graphics chip, ended by the system, or out of memory. */
export type CameraMode = 'ok' | 'slow' | 'gpu-fails' | 'killed' | 'out-of-memory'

/** Put a stand-in for the clip engine in `binDir`, for the graphics chip and the processor. Returns how to change what it does. */
export function installFakeCamera(binDir: string, log: string): (mode: CameraMode) => void {
  const modeFile = `${log}.mode`
  const read = `fs.existsSync(${JSON.stringify(modeFile)}) ? fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8') : 'ok'`
  for (const folder of ['sd', 'sd-cpu'])
    installFakePainter(binDir, {
      log,
      folder,
      draws: `() => {
  const mode = ${read}
  // After the job is written down, as an engine that dies in the middle of one.
  if (mode === 'killed') setImmediate(() => process.kill(process.pid, 'SIGKILL'))
  if (mode === 'slow') return { after: 1e9 }
  if (mode === 'gpu-fails' && ${String(folder === 'sd')}) return { error: 'ggml_vulkan: device lost' }
  if (mode === 'out-of-memory') return { error: 'out of memory' }
  return {}
}`
    })
  return (mode) => fs.writeFileSync(modeFile, mode)
}

/** What a fake painter did, oldest first. */
export function painterLog(log: string): FakePictureJob[] {
  if (!fs.existsSync(log)) return []
  return fs
    .readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakePictureJob)
}

/** The jobs it was given. */
export const paintedJobs = (log: string): FakePictureJob[] =>
  painterLog(log).filter(({ event }) => event === 'start')
