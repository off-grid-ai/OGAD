// OGAI-E's API is the one way to an engine. Code outside it that starts the engine service, frees its models or
// addresses its server directly skips the routing, the fallback and the record of what ran.
import fs from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'

const MAIN = path.resolve(__dirname, '..')
const PRO = path.resolve(__dirname, '../../../pro/main')
/** The API itself: its routes, and the gateway file that serves them. */
const THE_API = [path.join(MAIN, 'model-server') + path.sep, path.join(MAIN, 'model-server.ts')]
// Starting or freeing an engine, building an address on the engine service, or calling the chat engine's own port.
const DIRECT =
  /engineApi\s*\.\s*(?:ensure|unload)\s*\(|\.url\}\/api\/v1\b|127\.0\.0\.1:\$\{(?:this\.port|port|llm\.getPort\(\))\}\/(?:v1|health|props|completion)\b|postCompletionOnce\(this\./

function sources(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const at = path.join(dir, entry.name)
    if (entry.isDirectory())
      return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : sources(at)
    return /\.ts$/.test(entry.name) ? [at] : []
  })
}

/** Engine programs and engine workers, for every kind: chat, search, pictures, video, speech to text and voice. */
const ENGINE_PROGRAM =
  /llama-server|sd-server|sd-cli|whisper-server|whisper-cli|parakeet|qwen3-asr|sherpa|piper|mflux|kokoro|onnx|embeddings-worker|serverPath|resolveSd|resolveWhisper/i
const STARTS =
  /(?<![.\w])(?:spawn|execFile|fork)\s*\(|utilityProcess\s*\.\s*fork\s*\(|new Worker\s*\(/

const code = (file: string): string =>
  fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')

// What still has to move. A file leaves its list when its engine runs through ogai().run; nothing may join one.
const STILL_REACHES = [
  'src/main/accessibility/decision-runtime.ts',
  'src/main/llm/dedicated-llama-runtime.ts',
  'src/main/llm/llama-server.ts',
  'src/main/npu-compile.ts'
]
const STILL_STARTS = [
  'src/main/documents/ocr.ts',
  'src/main/embeddings.ts',
  'src/main/imagegen.ts',
  'src/main/llm/dedicated-llama-runtime.ts',
  'src/main/llm/llama-server.ts',
  'src/main/mflux.ts',
  'src/main/model-server/keep-loaded.ts',
  'src/main/npu-compile.ts',
  'src/main/onnx-host/utility-host.ts',
  'src/main/sd-server.ts',
  'src/main/transcription/whisper-server.ts',
  'src/main/tts-onnx.ts'
]
/** They start a recorder and a key listener, and only name an engine. */
const NOT_ENGINES = ['pro/main/dictation/controller.ts', 'pro/main/meeting-native.ts']

it('reaches an engine only through the OGAI-E API', () => {
  const around = [...sources(MAIN), ...sources(PRO)]
    .filter((file) => !THE_API.some((own) => file.startsWith(own)))
    .filter((file) => DIRECT.test(code(file)))
    .map((file) => path.relative(path.resolve(MAIN, '../..'), file))
  expect(around.sort()).toEqual(STILL_REACHES)
})

it('starts no engine of its own, for any kind', () => {
  const own = [...sources(MAIN), ...sources(PRO)]
    .filter((file) => !file.endsWith(path.join('model-server', 'lemonade-process.ts')))
    .filter((file) => STARTS.test(code(file)) && ENGINE_PROGRAM.test(code(file)))
    .map((file) => path.relative(path.resolve(MAIN, '../..'), file))
    .filter((file) => !NOT_ENGINES.includes(file))
  expect(own.sort()).toEqual(STILL_STARTS)
})
