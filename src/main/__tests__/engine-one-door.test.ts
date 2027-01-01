// OGAI-E is the one way to an engine: `ogai().run(...)`. This app starts none, holds none and carries none, in the
// open code, in Pro and in the shared packages, and it copies none of OGAI-E's rules. Whatever still does is named in a
// LEFT list until it is gone; nothing may join one, and a file that is done leaves its list.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'

const APP = path.resolve(__dirname, '../../..')
/** The shared packages, wherever this checkout links them from. */
const SHARED = path.dirname(fs.realpathSync(path.join(APP, 'node_modules/@offgrid/models')))
const CODE = ['src', 'packages', 'pro/main', 'pro/renderer', 'pro/shared']
const NOT_THE_APP = ['__tests__', 'node_modules', 'dist', 'coverage']

function sources(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const at = path.join(dir, entry.name)
    if (entry.isDirectory()) return NOT_THE_APP.includes(entry.name) ? [] : sources(at)
    return /(?<!\.d)\.[cm]?[jt]sx?$/.test(entry.name) &&
      !/\.(?:(?:db)?test|generated)\./.test(entry.name)
      ? [at]
      : []
  })
}
/** The file without its comments. `image/*` in a string opens none. */
const code = (file: string): string =>
  fs
    .readFileSync(file, 'utf8')
    .replace(
      /(^|[\s;,({[=])\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm,
      (_all, before?: string) => before ?? ''
    )
const slashes = (file: string): string => file.replaceAll(path.sep, '/')
const read = (found: string[], name: (file: string) => string): Map<string, string> =>
  new Map(found.map((file) => [name(file), code(file)]))
/** The code of every source file of this app, by its path in the repository. */
const app = read(
  CODE.flatMap((dir) => sources(path.join(APP, dir))),
  (file) => slashes(path.relative(APP, file))
)
/** The same for the packages both apps share, as `shared/models/src/...`. */
const shared = read(
  fs.readdirSync(SHARED).flatMap((name) => sources(path.join(SHARED, name, 'src'))),
  (file) => `shared/${slashes(path.relative(SHARED, file))}`
)
const everything = new Map([...app, ...shared])
/** Every file whose code says this. */
const saying = (what: RegExp, among: Map<string, string> = app): string[] =>
  [...among].flatMap(([file, text]) => (what.test(text) ? [file] : [])).sort()
const tracked = (dir: string, cwd = APP): string[] =>
  execFileSync('git', ['ls-files', dir], { cwd, encoding: 'utf8' })
    .split('\n')
    .filter((file) => file && fs.existsSync(path.join(cwd, file)))

// Starting or freeing an engine, building an address on one, or calling the chat engine's own port.
const DIRECT =
  /engineApi\s*\.\s*(?:ensure|unload)\s*\(|\.url\}\/api\/v1\b|127\.0\.0\.1:\$\{(?:this\.port|port|llm\.getPort\(\))\}(?:\/(?:v1|health|props|completion)\b|\$\{)|hostname:\s*UPSTREAM_HOST|postCompletionOnce\(this\./
/** The local API that people's other tools use answers with the engine's own words, so it still asks the engine
 *  itself, at the address these two give it. */
const LEFT_DIRECT = ['src/main/model-server.ts', 'src/main/vision/grounder-runtime.ts']

it('reaches an engine only through OGAI-E', () => {
  expect(saying(DIRECT)).toEqual(LEFT_DIRECT)
})

/** Any way to run a program, a worker or native code of our own. */
const STARTS =
  /child_process|worker_threads|utilityProcess|new Worker\s*\(|process\s*\.\s*dlopen|(?<![.\w])(?:spawn|execFile|fork)\s*\(/
/** Every file that does, and what it runs. None of these is AI. A new one is named here, or the test fails. */
const RUNS_NO_AI = {
  'packages/clipboard/src/adapters/electron.ts': 'AppleScript',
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
const LEFT_STARTS = ['src/main/performance-pack.ts']

it('starts no engine: every program, worker and native module it runs is named here', () => {
  expect(saying(STARTS)).toEqual([...Object.keys(RUNS_NO_AI), ...LEFT_STARTS].sort())
  expect(saying(STARTS, shared)).toEqual([])
})

/** One place that runs something, whatever it runs. */
const A_START =
  /(?<![.\w])(?:\w*[sS]pawn\w*|\w*[eE]xecFile\w*|exec(?:Sync|Async)?|fork)\s*\(|new Worker\s*\(|dlopen\s*\(|\.(?:spawn|execFile|fork)(?:Sync)?\s*\(/g
/** How many, with the ones it calls by another name: `const run = promisify(execFile)`. */
function startsIn(text: string): number {
  const renamed = [...text.matchAll(/(\w+)\s*=\s*promisify\(\s*(?:spawn|exec|fork)/g)]
    .map((found) => `${found[1]}(`)
    .filter((call) => call.match(A_START) === null)
  const calls = renamed.map(
    (call) => text.split(new RegExp(`(?<![.\\w])${call.slice(0, -1)}\\s*\\(`)).length - 1
  )
  return [...text.matchAll(A_START), ...calls.flatMap((count) => Array(count).fill(1))].length
}
/** How many such places each of those files has, so a new one can't hide in a file that is already named. */
const STARTS_IN = {
  'packages/clipboard/src/adapters/electron.ts': 1,
  'pro/main/ax-text.ts': 1,
  'pro/main/capture-wake.ts': 5,
  'pro/main/clipboard-desktop-shortcut.ts': 1,
  'pro/main/clipboard.ts': 1,
  'pro/main/dictation/app-names.ts': 1,
  'pro/main/dictation/controller.ts': 2,
  'pro/main/dictation/hotkey/push-to-talk.ts': 3,
  'pro/main/identity-discovery.ts': 1,
  'pro/main/meeting-detect.ts': 2,
  'pro/main/meeting-native.ts': 10,
  'pro/main/meeting-voices.ts': 1,
  'pro/main/meetings.ts': 5,
  'pro/main/notes/git-files.ts': 1,
  'pro/main/sync/computer-name.ts': 1,
  'pro/main/sync/macos-proximity.ts': 2,
  'pro/main/sync/tailnet-peers.ts': 1,
  'pro/main/sync/windows-firewall.ts': 1,
  'pro/main/text-injection.ts': 6,
  'pro/main/video/process.ts': 1,
  'pro/main/writing/overlay/overlay-service.ts': 1,
  'pro/main/writing/system-wide.ts': 1,
  'pro/renderer/scribe/scribe-client.ts': 1,
  'src/main/accessibility/ax-host.ts': 2,
  'src/main/accessibility/ax-linux.ts': 1,
  'src/main/accessibility/ax-win.ts': 1,
  'src/main/accessibility/native-app-macos.ts': 9,
  'src/main/accessibility/native-app-windows.ts': 1,
  'src/main/actions/native-helper.ts': 1,
  'src/main/actions/native-location.ts': 2,
  'src/main/actions/win-powershell.ts': 1,
  'src/main/best-settings.ts': 1,
  'src/main/browser/browser-cookie-import.ts': 3,
  'src/main/documents/extract-worker.ts': 0,
  'src/main/documents/extract.ts': 3,
  'src/main/documents/ocr.ts': 1,
  'src/main/documents/scans-worker.ts': 0,
  'src/main/intel-npu-driver.ts': 1,
  'src/main/kill-orphan-port.ts': 9,
  'src/main/linux-desktop.ts': 3,
  'src/main/llm/vram-probe.ts': 1,
  'src/main/media-text.ts': 1,
  'src/main/nvidia-driver.ts': 1,
  'src/main/secure-storage-bootstrap.ts': 1,
  'src/main/snap-plugs.ts': 1,
  'src/main/vision/computer-use-display-capture.ts': 1,
  'src/main/vision/focused-input.ts': 1,
  'src/main/vision/vision-host.ts': 4,
  'src/main/workspace/runner.ts': 3,
  'src/main/workspace/sandbox.ts': 2
}

it('adds no start to a file that already has one', () => {
  const starting = saying(STARTS).filter((file) => !LEFT_STARTS.includes(file))
  const counted = starting.map((file) => [file, startsIn(app.get(file)!)])
  expect(Object.fromEntries(counted)).toEqual(STARTS_IN)
})

/** Any way to reach another program or computer, `(secure ? https : http).get` too. */
const A_CALL =
  /(?<![.\w])fetch\s*\(|\bglobalThis\.fetch\b|\bhttps?\s*\.\s*(?:request|get)\s*\(|\bhttps\s*:\s*http\b|\bnet\s*\.\s*(?:fetch|request|connect|createConnection)\b|new (?:WebSocket|XMLHttpRequest|EventSource)\s*\(/
/** Every file that does, and who answers. An address can sit in a variable, so the file is named, not the address. */
const ASKS_NO_ENGINE = {
  'pro/main/console.ts': "the company's own console",
  'pro/main/google-authorization.ts': 'Google',
  'pro/main/google-rest.ts': 'Google',
  'pro/main/licensing/keygen-transport.ts': 'the license server',
  'pro/main/microsoft-authorization.ts': 'Microsoft',
  'pro/main/microsoft-rest.ts': 'Microsoft',
  'pro/main/notes/library.ts': 'a web page the person saves',
  'pro/main/sync/blob-channel-host.ts': 'the paired phone',
  'pro/main/sync/tcp-probe.ts': 'the paired phone',
  'pro/main/video/gateway.ts': 'a picture sent by its address',
  'pro/main/video/remote.ts': 'a server the person added',
  'pro/main/video/studio/remote-story.ts': 'a server the person added',
  'pro/main/video/studio/render.ts': 'the download of a model',
  'pro/main/writing/grammar-model.ts': 'the download of a model',
  'shared/analytics/src/sinks.ts': 'usage statistics',
  'shared/artifacts/src/index.ts': 'the page a person made, from inside it',
  'shared/models/src/adapters/node.ts': 'Hugging Face',
  'shared/models/src/hf-versions.ts': 'Hugging Face',
  'shared/models/src/hf.ts': 'Hugging Face',
  'shared/models/src/model-origin.ts': 'Hugging Face',
  'shared/models/src/providers.ts': 'a server the person added',
  'shared/policy/src/guardrails.ts': "the company's own guardrails",
  'shared/speech/src/client.ts': 'a server the person added',
  'shared/sync/src/adapters/node-tcp.ts': 'the paired phone',
  'shared/sync/src/recording-share-client.ts': 'the paired computer',
  'shared/sync/src/vault-share-client.ts': 'the paired computer',
  'src/main/accessibility/remote-decision.ts': 'a server the person added',
  'src/main/analytics/client.ts': 'usage statistics',
  'src/main/browser/browser-agent-models.ts':
    'servers named by hand for the development benchmark; no screen offers them',
  'src/main/documents/ocr.ts': 'the download of a model',
  'src/main/imagegen.ts': 'the download of a model',
  'src/main/llm/remote-chat.ts': 'a server the person added',
  'src/main/mcp-server.ts': 'a picture sent by its address',
  'src/main/mcp.ts': 'a connector the person added',
  'src/main/models-manager.ts': 'the download of a model',
  'src/main/models/remote-catalog.ts': 'our list of models',
  'src/main/remote-media-runtime.ts': 'a server the person added',
  'src/main/search/search-files.ts': 'the download of a model',
  'src/main/tools.ts': 'the web, for a search',
  'src/main/tools/offgrid-guide-tool.ts': 'our own guide',
  'src/main/vision/remote-vision-server.ts': 'a server the person added',
  'src/main/voices/voice-files.ts': 'the download of a voice',
  'src/renderer/src/components/MemoryChat/components/MessageRow.tsx': "the app's own sound",
  'src/renderer/src/components/VoiceBubble.tsx': "the app's own sound",
  'src/renderer/src/components/explore/comicBookReader.ts':
    "this app's own API, from an exported page",
  'src/renderer/src/lib/chat-queue-persistence.ts': 'a file held in memory',
  'src/renderer/src/preview/Preview.tsx': "the preview's own words"
}
const LEFT_CALLS = {
  'src/main/llm/http-post.ts': 'piece 4',
  'src/main/llm/stream.ts': 'no caller left: delete',
  'src/main/model-server.ts': 'piece 2',
  'src/main/model-server/run-whole.ts': 'piece 2',
  'src/main/performance-pack.ts': 'piece 3'
}

it('asks no engine over an address: everyone it talks to is named here', () => {
  expect(saying(A_CALL, everything)).toEqual(
    [...Object.keys(ASKS_NO_ENGINE), ...Object.keys(LEFT_CALLS)].sort()
  )
})

/** Fetching, unpacking or choosing the build of an engine. */
const ENGINE_DOWNLOAD =
  /engine-pins|performance-packs|PERFORMANCE_PACK|\.tar\.(?:gz|xz|zst)|engineManifest|installed\.json/
const LEFT_DOWNLOADS = {
  'src/main/engine-record.ts': 'no piece',
  'src/main/engine-updates-service.ts': 'piece 3',
  'src/main/engine-updates.ts': 'piece 3',
  'src/main/ogai.ts': 'piece 3',
  'src/main/performance-pack.ts': 'piece 3',
  'src/main/runtime-env.ts': 'no piece',
  'src/shared/performance-pack.ts': 'no piece'
}

it('downloads and unpacks no engine', () => {
  expect(saying(ENGINE_DOWNLOAD, everything)).toEqual(Object.keys(LEFT_DOWNLOADS).sort())
})

/** Native code reached by a name instead of an import. */
const BY_NAME =
  /createRequire|(?<![.\w]|private )require\s*\(\s*(?!['"])|\.node['"`]|\bdlopen\b|\bbindings\s*\(/
const LOADS_NO_AI = {
  'src/main/actions/native-location.ts': 'where the computer is',
  'src/main/runtime-env.ts': 'Electron, when it is there',
  'src/main/secure-storage-bootstrap.ts': 'the Mac keychain'
}

it('reaches no engine by a name', () => {
  expect(saying(BY_NAME, everything)).toEqual(Object.keys(LOADS_NO_AI).sort())
})

/**
 * Rules OGAI-E owns, and every file here that still has a copy. `piece N` is the thread that empties the line
 * (PLAN.md, 1 Jan 2027); `no piece` still needs an owner. `stays` says the same words for another reason.
 */
const COPIED_RULES: Record<
  string,
  { says: RegExp; left: Record<string, string>; stays?: Record<string, string> }
> = {
  'the oldest driver an engine takes': {
    says: /DRIVER_FLOOR|DriverVersions\b|DriverMeets|nvidia-smi/,
    left: {
      'src/main/backend-facts.ts': 'piece 4',
      'src/main/llm/vram-probe.ts': 'piece 4',
      'src/main/nvidia-driver.ts': 'piece 4',
      'src/main/performance-pack.ts': 'piece 3'
    }
  },
  'which chip or engine to use': {
    says: /nativeLadder|engineCandidates|planFastestSettings|planMobileFastestSettings|DEVICE_ROWS|acceleratorForEngine/,
    left: {
      'pro/main/video/studio/ipc.ts': 'no piece',
      'shared/models/src/fastest-settings-mobile.ts': 'no piece',
      'shared/models/src/fastest-settings.ts': 'no piece',
      'shared/models/src/index.ts': 'no piece',
      'src/main/backend-facts.ts': 'piece 4',
      'src/main/best-settings.ts': 'piece 4',
      'src/main/llm.ts': 'piece 4',
      'src/main/llm/specialist-model.ts': 'no piece',
      'src/shared/best-settings.ts': 'no piece',
      'src/shared/engine-accelerator.ts': 'no piece'
    }
  },
  'reading a tool request out of an answer': {
    says: /<\\?\/?tool_call|<\|tool_call|tool_call_start|<function=|<invoke|\[TOOL_CALLS\]/,
    left: {
      'shared/sync/src/chat-content.ts': 'no piece',
      'src/main/llm/sse-stream.ts': 'piece 1',
      'src/main/tools/tool-call-parse.ts': 'piece 1',
      'src/main/vision/model-adapters/fara-1-5.ts': 'no piece',
      'src/main/vision/model-adapters/holo-3-1.ts': 'no piece',
      'src/main/vision/model-adapters/ui-mate/policy.ts': 'no piece'
    }
  },
  "reading an engine's log or failure": {
    says: /ggml_|ErrorDeviceLost|ErrorOutOfDeviceMemory|cudaMalloc|failed to (?:allocate|initialize) |available context size|OFFGRID_BACKEND|\/[^'"\n]*out of memory[^'"\n]*\/i/,
    left: {
      'pro/main/video/studio/queue.ts': 'no piece',
      'shared/failures/src/explain.ts': 'no piece',
      'src/main/llama-error.ts': 'piece 4',
      'src/main/llm/http-post.ts': 'no piece',
      'src/main/runtime-backends.ts': 'no piece',
      'src/renderer/src/components/MemoryChat/utlis.tsx': 'no piece'
    }
  },
  'what is inside a model file': {
    says: /['"]GGUF['"]|['"`.]block_count|head_count|KNOWN_GGML_TYPES/,
    left: {
      'shared/models/src/image-engine.ts': 'no piece',
      'src/main/imagegen/unet-architecture.ts': 'no piece',
      'src/main/models/gguf-metadata.ts': 'no piece',
      'src/main/models/gguf-tensor-types.ts': 'no piece',
      'src/main/models/gguf.ts': 'no piece'
    }
  },
  "an engine's own settings": {
    says: /['"]--(?:flash-attn|cache-type|ctx-size|mmproj|spec-|diffusion-model|vae|sampling-method|checkpoint-min)|['"]-ngl['"]|buildLoadSettings/,
    left: {
      'shared/models/src/image-engine.ts': 'no piece',
      'shared/models/src/video-runtime.ts': 'no piece',
      'src/main/llm.ts': 'piece 4',
      'src/main/llm/settings-math.ts': 'no piece'
    }
  },
  'the memory a model takes': {
    says: /KV_GB_PER|kvPer\w+|kvBytes|kvScale|WORKING_SET_SHARE|RAM_MULTIPLIER/,
    left: {
      'shared/models/src/fastest-settings.ts': 'no piece',
      'shared/models/src/index.ts': 'no piece',
      'src/main/llm.ts': 'piece 4',
      'src/main/model-sizing.ts': 'no piece',
      'src/shared/best-settings.ts': 'no piece'
    }
  },
  'where the thinking ends': {
    says: /\.replace\(\s*\/[^\n]*think/,
    left: {
      'shared/models/src/chat-next-message.ts': 'no piece',
      'shared/models/src/conversation-compaction.ts': 'no piece',
      'shared/models/src/product-guide.ts': 'no piece',
      'shared/use/src/agent-grammar.ts': 'no piece',
      'shared/use/src/agent-loop.ts': 'no piece',
      'shared/writing/src/model-output.ts': 'no piece',
      'src/main/accessibility/ax-host.ts': 'no piece',
      'src/main/accessibility/decision-model-loader.ts': 'no piece',
      'src/main/imagegen/prompt-enhance.ts': 'no piece',
      'src/main/tasks/task-step-details.ts': 'no piece',
      'src/main/vision/vision-policy-runner.ts': 'no piece'
    }
  },
  'how to ask a model to think': {
    says: /enable_thinking|reasoning_strength|reasoning_format/,
    left: {
      'src/main/llm.ts': 'piece 4',
      'src/main/llm/chat-payload.ts': 'no piece',
      'src/main/llm/thinking-dialect.ts': 'no piece',
      'src/main/model-server.ts': 'piece 2'
    },
    stays: {
      'shared/models/src/model-card.ts': "what a model's own page says",
      'shared/models/src/refused-fields.ts': 'a server the person added',
      'src/main/api-docs.ts': 'an example on the page about our API',
      'src/main/browser/browser-agent-models.ts':
        'servers named by hand for the development benchmark',
      'src/main/llm/remote-chat.ts': 'a server the person added'
    }
  }
}

it.each(Object.entries(COPIED_RULES))('copies no rule about %s', (_rule, { says, left, stays }) => {
  expect(saying(says, everything)).toEqual(Object.keys({ ...left, ...stays }).sort())
})

/** Libraries that run a model, or carry one. `ollama` only talks to a server the person runs. */
const AI_LIBRARY =
  /onnx|transformers|tensorflow|tfjs|(?<!o)llama(?!index)|whisper|sherpa|kokoro|piper|vosk|parakeet|ocr|tesseract|paddle|openvino|\bmlx|executorch|litert|mediapipe|gguf|ggml|diffusion|coreml|nsfw|torch|wake-?word|porcupine|picovoice|silero|\bvad\b/i

it('installs no AI library', () => {
  const manifests = [
    ...['package.json', 'pro/package.json'].map((name) => path.join(APP, name)),
    ...fs.readdirSync(SHARED).map((name) => path.join(SHARED, name, 'package.json'))
  ]
  const installed = manifests.flatMap((file) => {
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
    saying(
      /(?:from|import|require)\s*\(?\s*['"](?:onnxruntime|@huggingface|@xenova|node-llama)/,
      everything
    )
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
  expect([...new Set(carried)].sort()).toEqual(PROGRAMS)
  const native = ['native', 'pro/native'].flatMap((dir) => {
    const at = path.join(APP, dir)
    return fs.existsSync(at) ? fs.readdirSync(at) : []
  })
  expect(native.filter((name) => !NATIVE.includes(name))).toEqual([])
})

/** Programs, libraries and models, by the end of their name. */
const HEAVY =
  /\.(?:so(?:\.\d+)*|a|dylib|dll|exe|node|jar|wasm|onnx|pte|gguf|safetensors|tflite|litertlm|mnn|bin|mlmodelc?|zip|gz|xz|zst|7z)$|\.(?:xc)?framework\//i

it('carries no engine or model anywhere else, in Pro and the shared packages too', () => {
  const pro = path.join(APP, 'pro')
  const places = [APP, SHARED, ...(fs.existsSync(path.join(pro, 'package.json')) ? [pro] : [])]
  expect(places.flatMap((at) => tracked('.', at)).filter((file) => HEAVY.test(file))).toEqual([])
})
