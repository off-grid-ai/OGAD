// OGAI-E's engine folder for tests, as every installer carries it: `engine.json`, the engines under `bin`, and `lemond`,
// which is a small script here. It starts the engine program for the chip it is told, as Lemonade does, and passes
// requests on to it. The app, the SDK and OGAI-E's server in front of it are the real ones.
import fs from 'node:fs'
import path from 'node:path'

const SCRIPT = `#!${process.execPath}
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const path = require('node:path')
const { spawn } = require('node:child_process')
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
const config = JSON.parse(fs.readFileSync(path.join(args.at(-1), 'config.json'), 'utf8'))
const { llamacpp, onnxruntime, executorch, whispercpp, sdcpp } = config
// A Mac has one program for its graphics chip and the processor, and Lemonade offers it for the graphics chip only.
const onMac = llamacpp.backend === 'metal'
const chips = (onMac ? ['metal'] : ['cuda', 'vulkan', 'cpu']).filter((chip) => llamacpp[chip + '_bin'])
const models = new Map()
const loaded = new Map()
// The models that come with the engines, from the list OGAI-E writes for it.
const list = path.join(args.at(-1), 'user_models.json')
if (fs.existsSync(list))
  for (const [id, { checkpoint, checkpoints = { main: checkpoint }, ...row }] of Object.entries(JSON.parse(fs.readFileSync(list, 'utf8'))))
    models.set(id, { id, ...row, checkpoints, downloaded: true })
const bare = (name) => name.replace(/^user\\./, '')
const failed = { error: { message: 'llama-server failed to start', type: 'model_load_error' } }
const freePort = () => new Promise((resolve) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)) })
})
// Lemonade waits for as long as the engine lives, and one stuck in the kernel outlives even a forced end.
const stuck = () => fs.existsSync(path.join(path.dirname(path.dirname(llamacpp[chips[0] + '_bin'])), 'stuck'))
/** The answers being written, and by which model. */
const writing = new Map()
const free = (id) => new Promise((resolve) => {
  if (stuck()) return
  const one = loaded.get(id)
  loaded.delete(id)
  if (!one?.child || one.child.exitCode !== null || one.child.signalCode !== null) return resolve()
  one.child.once('exit', resolve)
  one.child.kill('SIGTERM')
})
// Search models and voices: the engine service starts their own program, once, when one is first asked for.
const startSearch = async (id, chip = 'cpu') => {
  const at = await freePort()
  const { recipe, checkpoints } = models.get(id)
  const program = (recipe === 'executorch' ? executorch : onnxruntime)[chip + '_bin']
  const child = spawn(program, ['--model-path', checkpoints.main, '--port', String(at)], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, FAKE_CHIP: chip } })
  const url = 'http://127.0.0.1:' + at
  while (!(await fetch(url + '/health').then((reply) => reply.ok, () => false))) {
    if (child.exitCode !== null) throw new Error(path.basename(program) + ' failed to start')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  loaded.set(id, { model_name: id, recipe, backend_url: url, recipe_options: { [recipe + '_backend']: chip }, child })
}
const starting = new Map()
const search = (route) => async (body) => {
  const id = bare(body.model)
  if (!models.has(id)) return [404, { error: { message: 'model not found' } }]
  if (!loaded.has(id)) {
    if (!starting.has(id)) starting.set(id, startSearch(id).finally(() => starting.delete(id)))
    await starting.get(id)
  }
  const reply = await fetch(loaded.get(id).backend_url + route, { method: 'POST', body: JSON.stringify(body) })
  if (reply.headers.get('content-type') === 'audio/wav') return [200, Buffer.from(await reply.arrayBuffer())]
  return [reply.status, await reply.json()]
}
// Whisper: its own program for each model, started when the model is first asked for.
const listeners = (onMac ? ['metal'] : ['cuda', 'vulkan', 'cpu']).filter((chip) => fs.existsSync(whispercpp?.[chip + '_bin'] ?? ''))
const leaving = new (require('node:async_hooks').AsyncLocalStorage)()
const hearing = {}
const startWhisper = async (id, { whispercpp_backend: chip = listeners[0], whispercpp_args = '' } = {}) => {
  const at = await freePort()
  const { recipe, checkpoints } = models.get(id)
  const child = spawn(whispercpp[chip + '_bin'], ['-m', checkpoints.main, '--port', String(at), ...whispercpp_args.split(' ').filter(Boolean)], { stdio: ['ignore', 'inherit', 'inherit'] })
  const url = 'http://127.0.0.1:' + at
  while (!(await fetch(url + '/health').then((reply) => reply.ok, () => false))) {
    if (child.exitCode !== null) throw new Error('whisper-server failed to start')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  loaded.set(id, { model_name: id, recipe, backend_url: url, recipe_options: { whispercpp_backend: chip, whispercpp_args }, child })
}
// Pictures: a program for each chip, started on the chip the load names.
const painters = ['cuda', 'metal', 'vulkan', 'cpu'].filter((chip) => fs.existsSync(sdcpp?.[chip + '_bin'] ?? ''))
const startPainter = async (id, { 'sd-cpp_backend': chip = painters[0], sdcpp_args = '' }) => {
  const at = await freePort()
  const { recipe, checkpoints } = models.get(id)
  const parts = checkpoints.vae
    ? ['--diffusion-model', checkpoints.main, ...(checkpoints.text_encoder ? ['--llm', checkpoints.text_encoder] : []), '--vae', checkpoints.vae]
    : ['-m', checkpoints.main]
  const own = [...sdcpp_args.matchAll(/"([^"]*)"|(\\S+)/g)].map(([, quoted, plain]) => quoted ?? plain)
  const child = spawn(sdcpp[chip + '_bin'], ['--listen-port', String(at), ...parts, ...own], { stdio: ['ignore', 'inherit', 'inherit'] })
  const url = 'http://127.0.0.1:' + at
  while (!(await fetch(url + '/sdcpp/v1/capabilities').then((reply) => reply.ok, () => false))) {
    if (child.exitCode !== null || child.signalCode !== null) return [500, { error: { message: 'sd-server failed to start', type: 'model_load_error' } }]
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  loaded.set(id, { model_name: id, recipe, backend_url: url + '/v1', recipe_options: { 'sd-cpp_backend': chip, sdcpp_args }, child })
  child.once('exit', (code, signal) => {
    if (loaded.get(id)?.child !== child) return
    loaded.delete(id)
    console.log('sd-server had exited with code ' + (signal === 'SIGKILL' ? 137 : code))
  })
  return { status: 'success' }
}
// A model folder with a file called "broken" in it does not run.
const answerAs = ({ id, recipe, checkpoints }, { messages }) => {
  if (fs.existsSync(path.join(checkpoints.main, 'broken'))) return [500, { error: { message: recipe + ' could not load the model' } }]
  const chip = loaded.get(id)?.recipe_options[recipe + '_backend'] ?? { mlx: 'metal', litert: 'gpu', anemll: 'ane' }[recipe]
  loaded.set(id, { model_name: id, recipe, recipe_options: { [recipe + '_backend']: chip } })
  return [200, { model: id, choices: [{ message: { role: 'assistant', content: recipe + ' on ' + chip + ': ' + messages.at(-1).content } }] }]
}
const extra = Object.fromEntries(Object.entries({ litert: ['gpu', 'cpu'], anemll: ['ane'] }).filter(([recipe]) => config[recipe]))
// MLX is put in its cache, beside its settings. It looks again when it is told to.
const lookForMlx = () => { if (fs.existsSync(path.join(path.dirname(args.at(-1)), 'cache', 'bin', 'mlx', 'metal', 'active.json'))) extra.mlx = ['metal'] }
lookForMlx()
process.on('SIGHUP', lookForMlx)
// How each chat model was last loaded, and those on their way back.
const lastLoad = new Map()
const returning = {}
const routes = {
  'GET /internal/config': () => config,
  'POST /api/v1/embeddings': search('/embeddings'),
  'POST /api/v1/rerank': search('/rerank'),
  'POST /api/v1/audio/speech': search('/audio/speech'),
  'GET /api/v1/health': () => ({ status: 'ok', all_models_loaded: [...loaded.values()].map(({ child, ...row }) => ({ ...row, pid: child?.pid })) }),
  'GET /api/v1/models': () => ({ data: [...models.values()] }),
  'GET /api/v1/system-info': () => ({ 'OS Version': process.env.FAKE_OS, recipes: { ...Object.fromEntries(Object.entries(extra).map(([recipe, on]) => [recipe, { backends: Object.fromEntries(on.map((chip) => [chip, { state: 'installed', devices: [chip] }])) }])), llamacpp: { default_backend: chips[0], backends: Object.fromEntries(chips.map((chip) => [chip, { state: 'installed', devices: [chip] }])) }, ...(listeners.length ? { whispercpp: { default_backend: listeners[0], backends: Object.fromEntries(listeners.map((chip) => [chip, { state: 'installed', devices: [chip] }])) } } : {}), ...(painters.length ? { 'sd-cpp': { default_backend: painters[0], backends: Object.fromEntries(painters.map((chip) => [chip, { state: 'installed', devices: [chip] }])) } } : {}), ...(onnxruntime ? { onnxruntime: { default_backend: 'cpu', backends: Object.fromEntries(['cuda', 'directml', 'webgpu', 'ane', 'cpu'].filter((chip) => onnxruntime[chip + '_bin']).map((chip) => [chip, { state: 'installed', devices: [chip] }])) } } : {}), ...(executorch ? { executorch: { default_backend: 'cpu', backends: { cpu: { state: 'installed', devices: ['cpu'] } } } } : {}) } }),
  'POST /api/v1/pull': ({ model_name, checkpoint, checkpoints = { main: checkpoint }, recipe, labels = [] }) => {
    const id = bare(model_name)
    // As the real one: it takes no voice or listener on these engines.
    const strange = labels.find((label) => ({ onnxruntime: ['tts', 'transcription'], llamacpp: ['transcription'] })[recipe]?.includes(label))
    if (strange) return [400, { error: "recipe '" + recipe + "' cannot serve '" + strange + "'" }]
    const known = models.get(id)
    if (known && JSON.stringify(known.checkpoints) !== JSON.stringify(checkpoints)) return [500, { error: 'already registered with different model metadata' }]
    models.set(id, { id, recipe, labels: ['custom', ...labels], checkpoints, downloaded: true })
    return { status: 'success' }
  },
  'POST /api/v1/audio/transcriptions': async (_, raw, type) => {
    const id = bare(/name="model"\\r\\n\\r\\n([^\\r]+)/.exec(raw.toString('latin1'))[1])
    if (!models.has(id)) return [404, { error: { message: 'model not found' } }]
    if (!loaded.has(id)) await (hearing[id] ??= startWhisper(id).finally(() => delete hearing[id]))
    const reply = await fetch(loaded.get(id).backend_url + '/inference', { method: 'POST', headers: { 'content-type': type }, body: raw, signal: leaving.getStore() })
    return [reply.status, await reply.json()]
  },
  'POST /api/v1/delete': ({ model_name }) => (models.delete(bare(model_name)) ? { status: 'success' } : [404, { error: 'Model not found' }]),
  'POST /api/v1/load': async ({ model_name, ctx_size, llamacpp_backend: chip = chips[0], llamacpp_args = '', llamacpp_device: device = 'auto', ...options }) => {
    const id = bare(model_name)
    const { recipe, checkpoints } = models.get(id)
    // Settings that are saved stay on the model's row, which is how OGAI-E knows someone chose them.
    if (options.save_options) models.get(id).recipe_options = { ...options, ctx_size, llamacpp_args }
    if (recipe === 'llamacpp' && !chips.includes(chip)) return [500, failed]
    // Whisper is loaded for each recording: the same chip and flags again change nothing.
    const { whispercpp_backend: listener = listeners[0], whispercpp_args: flagged = '' } = options
    const before = loaded.get(id)?.recipe_options
    if (recipe === 'whispercpp' && before?.whispercpp_backend === listener && before.whispercpp_args === flagged) return { status: 'success' }
    await free(id)
    if (['mlx', 'litert', 'anemll'].includes(recipe)) {
      loaded.set(id, { model_name: id, recipe, recipe_options: options })
      return { status: 'success' }
    }
    if (recipe === 'sd-cpp') return startPainter(id, options)
    if (recipe === 'onnxruntime' || recipe === 'executorch') return startSearch(id, options[recipe + '_backend']).then(() => ({ status: 'success' }))
    if (recipe === 'whispercpp') return startWhisper(id, options).then(() => ({ status: 'success' }))
    const at = await freePort()
    const flags = [
      ...['-m', checkpoints.main, '--port', String(at)],
      ...(ctx_size ? ['--ctx-size', String(ctx_size)] : []),
      ...(device !== 'auto' ? ['--device', device] : onMac ? ['--device', 'MTL0'] : []),
      ...(checkpoints.mmproj ? ['--mmproj', checkpoints.mmproj] : []),
      ...(checkpoints.draft ? ['-md', checkpoints.draft] : []),
      // The count of chats is always said, as Lemonade says it: one, unless asked otherwise.
      ...(llamacpp_args.includes('--parallel') ? [] : ['--parallel', String(options.parallel_requests || 1)]),
      ...llamacpp_args.split(' ').filter(Boolean)
    ]
    // Said for an engine that keeps quiet about it: one that names its own layers does so after this.
    console.log('load_tensors: offloaded ' + (chip === 'cpu' || device === 'none' ? 0 : 25) + '/25 layers to GPU')
    const child = spawn(llamacpp[chip + '_bin'], flags, { stdio: ['ignore', 'inherit', 'inherit'] })
    const url = 'http://127.0.0.1:' + at
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) return [500, failed]
      const up = await fetch(url + '/health').then((reply) => reply.ok, () => false)
      if (up) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    loaded.set(id, { model_name: id, recipe, backend_url: url + '/v1', recipe_options: { ...options, ctx_size, llamacpp_args, llamacpp_backend: chip, llamacpp_device: device }, child })
    lastLoad.set(id, { ...options, model_name, ctx_size, llamacpp_backend: chip, llamacpp_args, llamacpp_device: device })
    child.once('exit', () => { if (loaded.get(id)?.child === child) loaded.delete(id) })
    return { status: 'success' }
  },
  'POST /api/v1/unload': async ({ model_name }) => {
    // As the real one: a model that is writing is freed when it has finished.
    while ([...writing.values()].some((id) => !model_name || id === bare(model_name))) await new Promise((resolve) => setTimeout(resolve, 20))
    await Promise.all((model_name ? [bare(model_name)] : [...loaded.keys()]).map(free))
    return { status: 'success' }
  },
  'POST /internal/pin': ({ model_name, pinned }) => {
    const one = loaded.get(bare(model_name))
    if (one) one.pinned = pinned
    return { status: 'success' }
  },
  'POST /internal/set': (changes) => {
    Object.assign(config, changes)
    return { status: 'success' }
  }
}
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk)).on('end', async () => {
    const raw = Buffer.concat(chunks)
    const { pathname } = new URL(req.url, 'http://localhost')
    const words = /^\\/api\\/v1(\\/(?:chat\\/)?completions)$/.exec(pathname)
    if (words) {
      const asked = JSON.parse(raw.toString())
      const other = models.get(bare(asked.model))
      // MLX, LiteRT and ANEMLL are not llama-server: they load at the first question, and say who they are.
      if (['mlx', 'litert', 'anemll'].includes(other?.recipe)) {
        const [status, said] = answerAs(other, asked)
        if (!asked.stream || status !== 200) return res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(said))
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        return res.end('data: ' + JSON.stringify({ choices: [{ delta: said.choices[0].message }] }) + '\\n\\ndata: [DONE]\\n\\n')
      }
      // As the real one: a chat model whose engine died is started again, as it was loaded, by the next question.
      const last = lastLoad.get(bare(asked.model))
      const again = !loaded.has(bare(asked.model)) && last && models.has(bare(asked.model)) && await (returning[last.model_name] ??= routes['POST /api/v1/load'](last).finally(() => delete returning[last.model_name]))
      const one = loaded.get(bare(asked.model))
      // A model that does not come back is answered with the failed load itself.
      if (!one && Array.isArray(again)) return res.writeHead(again[0], { 'content-type': 'application/json' }).end(JSON.stringify(again[1]))
      if (!one) return res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'model not loaded' } }))
      const pass = http.request(one.backend_url + words[1], { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': raw.length } }, (reply) => {
        res.writeHead(reply.statusCode, reply.headers)
        reply.on('aborted', () => res.destroy()).on('error', () => res.destroy())
        reply.pipe(res)
      })
      writing.set(pass, bare(asked.model))
      pass.on('error', () => res.destroy()).on('close', () => writing.delete(pass))
      res.on('close', () => { if (!res.writableEnded) pass.destroy() })
      return pass.end(raw)
    }
    const type = req.headers['content-type'] ?? ''
    const sent = raw.length && !type.startsWith('multipart/') ? JSON.parse(raw.toString()) : {}
    const gone = new AbortController()
    res.on('close', () => { if (!res.writableEnded) gone.abort() })
    const answer = (await leaving.run(gone.signal, async () => routes[req.method + ' ' + pathname]?.(sent, raw, type)).catch((error) => [500, { error: { message: String(error) } }])) ?? [404, { error: 'not found' }]
    const [status, body] = Array.isArray(answer) ? answer : [200, answer]
    if (Buffer.isBuffer(body)) return res.writeHead(status, { 'content-type': 'audio/wav' }).end(body)
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
})
server.listen(port, '127.0.0.1')
const quit = async () => {
  if (stuck()) for (const { child } of loaded.values()) child.kill('SIGKILL')
  if (stuck()) process.exit(0)
  await Promise.all([...loaded.keys()].map(free))
  process.exit(0)
}
process.on('SIGTERM', quit)
process.on('SIGINT', quit)
// The app holds the other end: when it goes, however it goes, so do the engines.
if (args.includes('--watchdog-fd')) new net.Socket({ fd: 3 }).on('close', quit).on('error', quit).resume()
`

/** Put the folder at `dir`, with the engine programs in `binDir`. */
export function installOgaiEngines(dir: string, binDir: string): void {
  fs.mkdirSync(dir, { recursive: true })
  const chip = fs.existsSync(path.join(binDir, 'llama-cuda'))
    ? 'cuda'
    : process.platform === 'darwin'
      ? 'metal'
      : 'vulkan'
  fs.writeFileSync(path.join(dir, 'engine.json'), JSON.stringify({ backend: chip, models: [] }))
  if (!fs.existsSync(path.join(dir, 'bin')))
    fs.symlinkSync(binDir, path.join(dir, 'bin'), 'junction')
  fs.writeFileSync(path.join(dir, 'lemond'), SCRIPT, { mode: 0o755 })
}
