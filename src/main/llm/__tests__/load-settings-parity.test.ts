/**
 * A llama.cpp model loaded through OGAI-E gets the flags the app gives its own llama-server.
 * Checked at the terminal artifact, for every combination of what a person or a machine decides:
 * the app's argv on one side, and on the other the SDK's settings after OGAI-E's own rules and translation.
 *
 * Until the app stops starting llama-server itself, those choices are written in two places. This
 * test is what keeps them one; it goes when buildLaunchArgs does.
 */
import { describe, expect, it } from 'vitest'
import { fillIn, loadOptions, planChats } from 'ogai-e'
import { buildLaunchArgs, buildLoadSettings, type LaunchArgsInput } from '../settings-math'

type Flags = Record<string, string>

/** Flags OGAI-E sets for every model, from the model it was given and its own port. */
const SET_BY_OGAI = new Set(['-m', '--mmproj', '--port', '--host', '-lv', '--metrics'])

function flagsOf(argv: string[]): Flags {
  const flags: Flags = {}
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i]!
    const next = argv[i + 1]
    const hasValue = next !== undefined && !/^-{1,2}[a-z]/i.test(next)
    if (!SET_BY_OGAI.has(name)) flags[name] = hasValue ? next : 'on'
    if (hasValue) i++
  }
  // Sharing one context between one chat is the same as that chat having it.
  if (flags['--parallel'] === '1') delete flags['--kv-unified']
  return flags
}

/** The argv the engine service builds from OGAI-E's load options. */
function engineArgv(input: LaunchArgsInput): string[] {
  const asked = buildLoadSettings(input)
  const settled = planChats(asked, {
    platform: input.slotPlatform,
    totalMemoryGb: input.slotTotalMemoryGb,
    freeMemoryMB: input.slotFreeMemoryMB,
    weightsMB: input.weightsMB,
    kvShape: input.kvShape,
    architecture: input.architecture
  }).settings
  const settings = fillIn(input.gatewayMode === 'team' ? settled : { ...asked, parallel: 1 }, {
    files: {
      main: input.modelPath,
      ...(input.mmProjPath ? { mmproj: input.mmProjPath } : {})
    },
    totalRamBytes: input.totalRamBytes ?? 32 * GB,
    logicalCores: 16,
    coreQuota: null
  })
  const { ctx_size, parallel_requests, llamacpp_args, llamacpp_backend } = loadOptions(
    'llamacpp',
    settings
  )
  const secondModel = settings.speculative?.model
  const slots = Number(parallel_requests)
  const line = String(llamacpp_args ?? '')
  return [
    // It gives each chat the whole context, unless it is told nothing about how many there are.
    '-c',
    String(Number(ctx_size) * Math.max(1, slots)),
    ...(slots > 0 ? ['--parallel', String(slots)] : []),
    // Its cpu backend is the app's "no device".
    ...(llamacpp_backend === 'cpu' ? ['--device', 'none'] : []),
    // The second model goes in as one of the model's files, and the engine service adds its flag.
    ...(secondModel ? ['--spec-draft-model', secondModel] : []),
    ...(line.match(/"[^"]*"|\S+/g) ?? []).map((word) => word.replaceAll('"', ''))
  ]
}

const GB = 1024 ** 3
const BASE: LaunchArgsInput = {
  modelPath: '/models/chat.gguf',
  mmProjPath: '',
  port: 8439,
  effectiveCtxSize: 32768,
  gpuLayers: undefined,
  flashAttn: false,
  kvCacheType: 'f16',
  threads: undefined,
  batchSize: undefined
}
const TEAM: Partial<LaunchArgsInput> = {
  gatewayMode: 'team',
  slotTotalMemoryGb: 64,
  slotFreeMemoryMB: 40_000,
  weightsMB: 6_000,
  kvShape: { attentionLayers: 32, kvHeads: 8, keyDim: 128, valueDim: 128 },
  architecture: 'llama',
  recurrentSlotMB: 64
}
const DRAFT = '/My models/draft head.gguf'

/** Every value each choice can take. Choices that only make sense together share a row. */
const CHOICES: Partial<LaunchArgsInput>[][] = [
  [{}, { gpuLayers: 0 }, { gpuLayers: 30 }, { cpuOnly: true }, { cpuOnly: true, gpuLayers: 30 }],
  [{}, { flashAttn: true }, { flashAttnOff: true }],
  [
    {},
    { kvCacheType: 'q8_0', kvCacheTypeExplicit: true },
    { kvCacheType: 'q4_0', kvCacheTypeExplicit: true }
  ],
  [{}, { batchSize: 0 }, { batchSize: 700.9 }, { spillBatch: 4096 }],
  [
    {},
    { threads: 0 },
    {
      threads: 6,
      modelPath: '/models/UI-TARS-7B.gguf',
      mmProjPath: '/models/eyes.gguf',
      imageMinTokens: 1024
    }
  ],
  [{}, { totalRamBytes: 8 * GB }, { totalRamBytes: 64 * GB }],
  [
    {},
    { ...TEAM, slotPlatform: 'apple-unified' },
    { ...TEAM, slotPlatform: 'cuda', slotFreeMemoryMB: 9_000 },
    { ...TEAM, requestedSlots: 3 },
    { ...TEAM, requestedSlots: 1 }
  ],
  [
    {},
    { speculativeDecoding: 'off', draftModelPath: DRAFT },
    { speculativeDecoding: 'ngram', draftModelPath: DRAFT, speculativeDraftMax: 5 },
    { speculativeDecoding: 'mtp' },
    { speculativeDecoding: 'mtp', draftModelPath: DRAFT, speculativeDraftMax: 5 },
    { speculativeDecoding: 'draft' },
    { speculativeDecoding: 'draft', draftModelPath: DRAFT },
    { speculativeDecoding: 'draft', draftModelPath: DRAFT, speculativeDraftMax: 5 },
    { speculativeDecoding: 'dflash', draftModelPath: DRAFT },
    { speculativeDecoding: 'dflash', draftModelPath: DRAFT, draftHeadType: 'draft-eagle3' }
  ]
]

function* everyCombination(
  choices = CHOICES,
  picked: LaunchArgsInput = BASE
): Generator<LaunchArgsInput> {
  const [first, ...rest] = choices
  if (!first) yield picked
  else for (const choice of first) yield* everyCombination(rest, { ...picked, ...choice })
}

describe('a llama.cpp model loaded through OGAI-E', () => {
  it('gets the same flags as the llama-server the app starts, for every combination', () => {
    const different: { input: LaunchArgsInput; app: Flags; ogai: Flags }[] = []
    let checked = 0
    for (const input of everyCombination()) {
      checked++
      // OGAI-E's own rule here is stricter: with flash attention off it never packs the cache (its chat-plan tests).
      if (input.gatewayMode === 'team' && input.flashAttnOff && !input.kvCacheTypeExplicit) continue
      const app = flagsOf(buildLaunchArgs(input))
      const ogai = flagsOf(engineArgv(input))
      // Where memory holds one chat only, OGAI-E leaves out the bigger batch that several chats share.
      if (input.gatewayMode === 'team' && ogai['--parallel'] === '1' && !ogai['-b']) {
        delete app['-b']
        delete app['-ub']
      }
      const same =
        Object.keys(app).length === Object.keys(ogai).length &&
        Object.entries(app).every(([name, value]) => ogai[name] === value)
      if (!same && different.length < 3) different.push({ input, app, ogai })
    }
    expect(different).toEqual([])
    expect(checked).toBe(CHOICES.reduce((all, row) => all * row.length, 1))
  })
})
