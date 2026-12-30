// OGAI-E is the one way to an engine: `ogai().run(...)`. This app starts none, holds none and carries none, in the
// open code and in Pro. Whatever still does is named in a LEFT list until it is gone; nothing may join one.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'

const APP = path.resolve(__dirname, '../../..')
const CODE = ['src', 'pro/main', 'pro/renderer', 'pro/shared']

function sources(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const at = path.join(dir, entry.name)
    if (entry.isDirectory())
      return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : sources(at)
    return /\.tsx?$/.test(entry.name) ? [at] : []
  })
}
const code = (file: string): string =>
  fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')
/** Every source file whose code says this, as a path in the repository. */
const files = CODE.flatMap((dir) => sources(path.join(APP, dir)))
const saying = (what: RegExp): string[] =>
  files
    .filter((file) => what.test(code(file)))
    .map((file) => path.relative(APP, file).replaceAll(path.sep, '/'))
    .sort()
const tracked = (dir: string): string[] =>
  execFileSync('git', ['ls-files', dir], { cwd: APP, encoding: 'utf8' })
    .split('\n')
    .filter((file) => file && fs.existsSync(path.join(APP, file)))

/** OGAI-E's own routes, served to people's other apps through this one's gateway. */
const THE_API = /^src\/main\/model-server(\/|\.ts$)/
// Starting or freeing an engine, building an address on the engine service, or calling the chat engine's own port.
const DIRECT =
  /engineApi\s*\.\s*(?:ensure|unload)\s*\(|\.url\}\/api\/v1\b|127\.0\.0\.1:\$\{(?:this\.port|port|llm\.getPort\(\))\}\/(?:v1|health|props|completion)\b|postCompletionOnce\(this\./

it('reaches an engine only through OGAI-E', () => {
  expect(saying(DIRECT).filter((file) => !THE_API.test(file))).toEqual([])
})

/** Any way to run a program, a worker or native code of our own. */
const STARTS =
  /child_process|worker_threads|utilityProcess|new Worker\s*\(|process\s*\.\s*dlopen|(?<![.\w])(?:spawn|execFile|fork)\s*\(/
/** Every file that does, and what it runs. None of these is AI. A new one is named here, or the test fails. */
const RUNS_NO_AI = {
  'pro/main/ax-text.ts': "a Mac app's own text",
  'pro/main/capture-wake.ts': "the system's own nightly wake",
  'pro/main/clipboard-desktop-shortcut.ts': 'the desktop settings of Linux',
  'pro/main/clipboard.ts': 'AppleScript',
  'pro/main/dictation/app-names.ts': 'the name of the app in front',
  'pro/main/dictation/controller.ts': 'the microphone recorder',
  'pro/main/dictation/hotkey/push-to-talk.ts': 'the key listener',
  'pro/main/identity-discovery.ts': "git and the system, for the person's own name",
  'pro/main/meeting-detect.ts': 'which meeting app is open',
  'pro/main/meeting-native.ts': 'the meeting recorder and ffmpeg',
  'pro/main/meeting-voices.ts': 'ffmpeg',
  'pro/main/meetings.ts': 'ffmpeg',
  'pro/main/notes/git-files.ts': 'git',
  'pro/main/sync/computer-name.ts': "the computer's name",
  'pro/main/sync/macos-proximity.ts': 'the helper that finds phones nearby',
  'pro/main/sync/tailnet-peers.ts': 'Tailscale',
  'pro/main/sync/windows-firewall.ts': 'the Windows firewall',
  'pro/main/text-injection.ts': 'the paste key',
  'pro/main/video/process.ts': 'ffmpeg',
  'pro/main/writing/overlay/overlay-service.ts': 'the overlay that underlines text in other apps',
  'pro/main/writing/system-wide.ts': 'the copy and paste keys',
  'pro/renderer/scribe/scribe-client.ts': 'spelling and written rules',
  'src/main/accessibility/ax-host.ts': "a Mac app's own text",
  'src/main/accessibility/ax-linux.ts': "a Linux app's own text",
  'src/main/accessibility/ax-win.ts': "a Windows app's own text",
  'src/main/accessibility/native-app-macos.ts': 'opening an app',
  'src/main/accessibility/native-app-windows.ts': 'opening an app',
  'src/main/actions/native-helper.ts': 'calendar, contacts and reminders',
  'src/main/actions/native-location.ts': 'where the computer is',
  'src/main/actions/win-powershell.ts': 'Windows settings',
  'src/main/best-settings.ts': "the computer's memory and chip",
  'src/main/browser/browser-cookie-import.ts': "the browser's own key",
  'src/main/documents/extract-worker.ts': 'reading files',
  'src/main/documents/extract.ts': 'reading files',
  'src/main/documents/ocr.ts': 'drawing the pages of a PDF, which OGAI-E then reads',
  'src/main/documents/scans-worker.ts': 'drawing the pages of a PDF',
  'src/main/intel-npu-driver.ts': 'the driver version',
  'src/main/kill-orphan-port.ts': 'ending what an old version left running',
  'src/main/linux-desktop.ts': 'the desktop settings of Linux',
  'src/main/llm/vram-probe.ts': "the graphics card's memory",
  'src/main/media-text.ts': 'ffmpeg',
  'src/main/nvidia-driver.ts': 'the driver version',
  'src/main/secure-storage-bootstrap.ts': 'the Mac keychain',
  'src/main/snap-plugs.ts': "Snap's permissions",
  'src/main/vision/computer-use-display-capture.ts': 'a picture of the screen',
  'src/main/vision/focused-input.ts': 'the field in use',
  'src/main/vision/vision-host.ts': 'the mouse and keyboard',
  'src/main/workspace/runner.ts': "the person's own commands",
  'src/main/workspace/sandbox.ts': "the box the person's commands run in"
}
const LEFT_STARTS = [
  'src/main/engine-updates.ts',
  'src/main/llm/gpu-device-probe.ts',
  'src/main/model-server/lemonade-process.ts',
  'src/main/performance-pack.ts'
]

it('starts no engine: every program, worker and native module it runs is named here', () => {
  expect(saying(STARTS)).toEqual([...Object.keys(RUNS_NO_AI), ...LEFT_STARTS].sort())
})

/** Libraries that run a model, or carry one. `ollama` only talks to a server the person runs. */
const AI_LIBRARY =
  /onnx|transformers|tensorflow|tfjs|(?<!o)llama(?!index)|whisper|sherpa|kokoro|piper|vosk|parakeet|ocr|tesseract|paddle|openvino|\bmlx|executorch|litert|mediapipe|gguf|ggml|diffusion|coreml|nsfw|torch|wake-?word|porcupine|picovoice|silero|\bvad\b/i

it('installs no AI library', () => {
  const installed = ['package.json', 'pro/package.json'].flatMap((name) => {
    const file = path.join(APP, name)
    if (!fs.existsSync(file)) return []
    const { dependencies, devDependencies, optionalDependencies } = JSON.parse(
      fs.readFileSync(file, 'utf8')
    ) as Record<string, Record<string, string> | undefined>
    return Object.keys({ ...dependencies, ...devDependencies, ...optionalDependencies })
  })
  expect(installed.length).toBeGreaterThan(0)
  expect(installed.filter((name) => AI_LIBRARY.test(name))).toEqual([])
  // Nor one it only gets through another package.
  expect(
    saying(/(?:from|import|require)\s*\(?\s*['"](?:onnxruntime|@huggingface|@xenova|node-llama)/)
  ).toEqual([])
})

/** What it carries in `resources/bin`: programs for the system it runs on. */
const PROGRAMS = [
  'LICENSE',
  'actions-helper',
  'computer-use-capture',
  'dictation-hotkey',
  'ffmpeg',
  'licenses',
  'meeting-recorder',
  'text-extractor'
]
const LEFT_CARRIES = ['llama', 'sd']
/** Our own programs, built from these folders. */
const NATIVE = [
  'keychain-bootstrap',
  'location',
  'proximity',
  'scribe-overlay',
  'scribe-overlay-linux',
  'scribe-overlay-win'
]

it('carries no engine and no engine source', () => {
  const carried = tracked('resources/bin').map((file) => file.split('/')[2]!)
  expect([...new Set(carried)].sort()).toEqual([...PROGRAMS, ...LEFT_CARRIES].sort())
  const native = ['native', 'pro/native'].flatMap((dir) => {
    const at = path.join(APP, dir)
    return fs.existsSync(at) ? fs.readdirSync(at) : []
  })
  expect(native.filter((name) => !NATIVE.includes(name))).toEqual([])
})
