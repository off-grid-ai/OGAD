#!/usr/bin/env node
// Check a staged Mac MLX engine folder the way the app uses it: start lemond with the app's settings for a folder
// that serves MLX only, let it fetch while MLX installs (as the app does when a person adds MLX), then chat with
// an MLX model from a models folder. Prints how long each step took.
//
//   node scripts/check-mac-mlx-engine.mjs <engine folder> <Hugging Face MLX model> <work folder>
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const [engine, repo, work] = process.argv.slice(2)
if (!engine || !repo || !work) {
  console.error('check-mac-mlx-engine.mjs <engine folder> <Hugging Face MLX model> <work folder>')
  process.exit(1)
}
const started = Date.now()
const seconds = () => ((Date.now() - started) / 1000).toFixed(1)
const say = (line) => console.log(`[${seconds()} s] ${line}`)

// The model: every file of the repo into a folder named for it, as a person puts one in their models folder.
const name = repo.split('/').pop()
const model = path.join(work, 'models', name)
fs.mkdirSync(model, { recursive: true })
const listed = await fetch(`https://huggingface.co/api/models/${repo}`)
const listing = await listed.json()
// A repo that is gone answers with an error and no files: stop here, not at an empty folder later.
if (!listed.ok || !listing.siblings?.length)
  throw new Error(`${repo} lists no files: ${JSON.stringify(listing).slice(0, 200)}`)
for (const { rfilename } of listing.siblings) {
  if (rfilename.startsWith('.') || rfilename.endsWith('.md')) continue
  const reply = await fetch(`https://huggingface.co/${repo}/resolve/main/${rfilename}`)
  if (!reply.ok) throw new Error(`${rfilename}: HTTP ${reply.status}`)
  fs.mkdirSync(path.dirname(path.join(model, rfilename)), { recursive: true })
  fs.writeFileSync(path.join(model, rfilename), Buffer.from(await reply.arrayBuffer()))
}
if (!fs.existsSync(path.join(model, 'config.json'))) throw new Error(`${repo} has no config.json`)
say(`downloaded ${repo}: ${fs.readdirSync(model).join(', ')}`)

const port = 13_620
const key = randomBytes(24).toString('hex')
const config = path.join(work, 'config')
const cache = path.join(work, 'cache')
fs.mkdirSync(config, { recursive: true })
fs.mkdirSync(cache, { recursive: true })
// What lemonadeConfig() writes for a folder that serves MLX only: no core engine.
fs.writeFileSync(
  path.join(config, 'config.json'),
  JSON.stringify({
    config_version: 2,
    host: '127.0.0.1',
    port,
    websocket_port: port + 1,
    broadcast: false,
    telemetry: false,
    offline: true,
    no_fetch_executables: true,
    auto_check_model_updates: false,
    auto_update_models: false,
    max_loaded_models: 2
  })
)
fs.writeFileSync(
  path.join(config, 'user_models.json'),
  JSON.stringify({
    [name]: { checkpoint: model, labels: ['custom'], recipe: 'mlx', source: 'local_path' }
  })
)
const log = fs.openSync(path.join(work, 'lemonade.log'), 'w')
const child = spawn(
  path.join(engine, 'lemond'),
  ['--port', String(port), '--host', '127.0.0.1', '--no-broadcast', cache, config],
  {
    cwd: engine,
    // Python, mlx-lm and their caches stay in this check's folder, never in the runner's home.
    env: {
      ...process.env,
      LEMONADE_API_KEY: key,
      UV_CACHE_DIR: path.join(work, 'uv-cache'),
      UV_PYTHON_INSTALL_DIR: path.join(work, 'uv-python'),
      XDG_CACHE_HOME: path.join(work, 'xdg-cache'),
      HF_HOME: path.join(work, 'hf')
    },
    stdio: ['ignore', log, log]
  }
)
const api = (route, body) =>
  fetch(`http://127.0.0.1:${port}${route}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    ...(body ? { body: JSON.stringify(body) } : {})
  })
try {
  let up = false
  for (let i = 0; i < 150 && !up && child.exitCode === null; i++) {
    up = await api('/api/v1/health').then(
      (reply) => reply.ok,
      () => false
    )
    if (!up) await new Promise((resolve) => setTimeout(resolve, 200))
  }
  if (!up) throw new Error('lemond did not start')
  say('lemond is up')

  await api('/internal/set', { offline: false, no_fetch_executables: false })
  const install = await api('/api/v1/install', { recipe: 'mlx', backend: 'metal', stream: true })
  const said = await install.text()
  await api('/internal/set', { offline: true, no_fetch_executables: true })
  if (!fs.existsSync(path.join(cache, 'bin', 'mlx', 'metal', 'active.json')))
    throw new Error(`MLX did not install: ${said.slice(-600)}`)
  say('MLX installed')

  const listed = (await (await api('/api/v1/models')).json()).data ?? []
  const id = listed.map((entry) => entry.id).find((entry) => entry.endsWith(name))
  if (!id) throw new Error(`${name} is not among ${listed.map((entry) => entry.id).join(', ')}`)
  const reply = await api('/api/v1/chat/completions', {
    model: id,
    messages: [{ role: 'user', content: 'What is the capital of France? Answer in one word.' }],
    max_tokens: 16,
    temperature: 0
  })
  const body = await reply.json()
  const answer = body.choices?.[0]?.message?.content ?? ''
  say(`answer: ${JSON.stringify(answer)}`)
  if (!reply.ok || !answer.trim()) {
    say(`no answer: ${JSON.stringify(body).slice(0, 600)}`)
    say(`mlx_lm.server on its own, for its traceback:\n${await mlxServerAlone()}`)
    throw new Error('MLX gave no answer')
  }
  const backend = await (await api('/api/v1/health')).json()
  say(`loaded: ${JSON.stringify(backend.all_models_loaded ?? backend).slice(0, 400)}`)
} finally {
  child.kill('SIGTERM')
}

/** Lemonade keeps mlx_lm.server's own output to itself: run it from the installed venv on the same model,
 *  ask once, and give back what it printed. */
async function mlxServerAlone() {
  const envs = path.join(cache, 'bin', 'mlx', 'metal', 'envs')
  const env = fs.existsSync(envs) ? fs.readdirSync(envs)[0] : undefined
  if (!env) return 'no MLX environment was installed'
  const port = 13_640
  const out = path.join(work, 'mlx-server.log')
  const server = spawn(
    path.join(envs, env, 'venv', 'bin', 'python'),
    ['-I', '-m', 'mlx_lm.server', '--model', model, '--host', '127.0.0.1', '--port', String(port)],
    { stdio: ['ignore', fs.openSync(out, 'w'), fs.openSync(out, 'a')] }
  )
  try {
    for (let i = 0; i < 120; i++) {
      if (
        await fetch(`http://127.0.0.1:${port}/v1/models`).then(
          (r) => r.ok,
          () => false
        )
      )
        break
      await new Promise((done) => setTimeout(done, 1000))
    }
    await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hi' }], max_tokens: 8 })
    }).catch(() => undefined)
  } finally {
    server.kill('SIGTERM')
  }
  return fs.readFileSync(out, 'utf8').split('\n').slice(-40).join('\n')
}
