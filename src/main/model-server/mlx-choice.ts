// Which engine runs a chat model that is installed twice, as a GGUF for llama.cpp and as an MLX folder: MLX
// only where it was measured faster on this computer and gave the same answers. Until it is measured, and
// wherever it loses, llama.cpp runs it.
import fs from 'node:fs'
import path from 'node:path'

/**
 * What makes two files the same model whatever their format: its layers and their sizes, and its name. A base
 * model and its fine-tunes share every size, so the name is what tells them apart.
 */
export interface ModelShape {
  layers: number
  hidden: number
  ffn: number
  heads: number
  /** The model's own name: the MLX folder's, or the GGUF's general.name (its file name when it has none). */
  name?: string
  /**
   * Other names a GGUF goes by: its file name, its catalog name. Many files' general.name says nothing of the
   * model ("Dense F32", "Checkpoint_0002500"), so any one of them may match the MLX folder's name.
   */
  aliases?: readonly string[]
}

/** A model saved by MLX: its config.json (a model that also sees keeps the text part under text_config). */
export function mlxShape(folder: string): ModelShape | null {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(folder, 'config.json'), 'utf8')) as Record<
      string,
      unknown
    >
    const text = (config.text_config as Record<string, unknown> | undefined) ?? config
    // A per-layer list counts as its largest value, as the GGUF side reads it.
    const one = (value: unknown): unknown =>
      Array.isArray(value) && value.every((item) => typeof item === 'number')
        ? Math.max(...(value as number[]))
        : value
    const shape = {
      layers: one(text.num_hidden_layers),
      hidden: one(text.hidden_size),
      ffn: one(text.intermediate_size),
      heads: one(text.num_attention_heads)
    }
    return Object.values(shape).every((value) => typeof value === 'number')
      ? { ...(shape as ModelShape), name: path.basename(folder) }
      : null
  } catch {
    return null
  }
}

/**
 * The same from a GGUF header's <arch>.block_count, embedding_length, feed_forward_length and head_count, named by
 * its general.name, or by its file name when the header has none.
 */
export function ggufShape(
  values: ReadonlyMap<string, unknown>,
  ...otherNames: (string | undefined)[]
): ModelShape | null {
  const arch = values.get('general.architecture')
  if (typeof arch !== 'string') return null
  const shape = {
    layers: values.get(`${arch}.block_count`),
    hidden: values.get(`${arch}.embedding_length`),
    ffn: values.get(`${arch}.feed_forward_length`),
    heads: values.get(`${arch}.attention.head_count`)
  }
  const named = values.get('general.name')
  const [name, ...aliases] = [
    ...new Set([typeof named === 'string' ? named.trim() : '', ...otherNames].filter(Boolean))
  ] as string[]
  return Object.values(shape).every((value) => typeof value === 'number')
    ? {
        ...(shape as ModelShape),
        ...(name ? { name } : {}),
        ...(aliases.length ? { aliases } : {})
      }
    : null
}

/** Words in a model's name that say how it was saved, not which model it is: quantisation and format. */
const FORMAT_WORD =
  /^(q\d+|iq\d+|\d+bit|bf16|f16|f32|fp16|fp8|int\d|mlx|gguf|awq|gptq|dwq|ud|k|m|s|l|xs|xxs|xl|0|1|optiq|msq|mxfp\d+|nvfp\d+|oq\d+e?)$/
/**
 * The chat-tuned release a name may or may not spell out: a GGUF's own name says "Qwen3 1.7B Instruct" where
 * its MLX copy is "Qwen3-1.7B-8bit". The MLX name may leave it out; it may not add one the GGUF lacks, since a
 * base GGUF named without "Base" ("Qwen2.5 7B") is not the Instruct model.
 */
const RELEASE_WORD = /^(instruct|it|chat)$/

/** A name's words, without how it was saved, sorted the same on every machine; release words come apart. */
function nameWords(name: string): { model: string; release: string[] } {
  const words = [
    ...new Set(
      name
        .toLowerCase()
        .replace(/\.gguf$/, '')
        .replace(/\d+\.\d+bit/g, '') // "4.4bit": a quantisation, not a version
        .split(/[^a-z0-9]+/)
        .filter((word) => word && !FORMAT_WORD.test(word))
    )
  ]
    // A fixed locale: the key must sort the same on every machine. The words are [a-z0-9] only.
    .sort((a, b) => a.localeCompare(b, 'en'))
  return {
    model: words.filter((word) => !RELEASE_WORD.test(word)).join(' '),
    release: words.filter((word) => RELEASE_WORD.test(word))
  }
}

/** One GGUF name and the MLX folder's name are the same model. */
function sameName(ggufName: string, mlxName: string): boolean {
  const gguf = nameWords(ggufName)
  const mlx = nameWords(mlxName)
  return gguf.model === mlx.model && mlx.release.every((word) => gguf.release.includes(word))
}

/**
 * The same model as a GGUF and an MLX folder: every size alike, and one of the GGUF's names the same as the
 * folder's once how each was saved is left out. A name not read pairs nothing.
 */
export const sameModel = (gguf: ModelShape, mlx: ModelShape): boolean =>
  gguf.layers === mlx.layers &&
  gguf.hidden === mlx.hidden &&
  gguf.ffn === mlx.ffn &&
  gguf.heads === mlx.heads &&
  !!mlx.name &&
  [gguf.name, ...(gguf.aliases ?? [])].some((name) => !!name && sameName(name, mlx.name!))

/** Questions with one right answer each: both engines must get the same ones right. */
export const MLX_CHECKS: readonly { question: string; answer: RegExp }[] = [
  { question: 'What is the capital of France? Answer in one word.', answer: /paris/i },
  { question: 'What is 17 times 23? Answer with the number only.', answer: /391/ },
  { question: 'Which planet is the largest in our solar system? One word.', answer: /jupiter/i }
]

/**
 * One engine's run of the checks: which it answered right, and the time to the full answer of a realistic turn
 * (about 200 tokens read, about 200 written): first word, reading and writing together.
 */
export interface EngineMeasure {
  right: boolean[]
  turnSeconds: number
  replyTokens: number
}

/** MLX must finish the turn at least this much sooner to take a model from llama.cpp: a tie stays where it is. */
const MLX_MARGIN = 1.05

/** Whether MLX takes this model: the same answers right, and the full answer at least 5% sooner. */
export function mlxWins(mlx: EngineMeasure, llama: EngineMeasure): boolean {
  const same =
    mlx.right.length === llama.right.length && mlx.right.every((ok, i) => ok === llama.right[i])
  return same && mlx.turnSeconds > 0 && mlx.turnSeconds * MLX_MARGIN <= llama.turnSeconds
}

/** A model installed in both forms, and what the measure found. */
export interface MlxChoice {
  gguf: string
  mlx: string
  use: 'mlx' | 'llamacpp'
  measured?: { mlx: EngineMeasure; llamacpp: EngineMeasure; at: number }
  /** Why MLX cannot run this model here: kept, so it is never measured or loaded again. */
  failed?: { reason: string; at: number }
}

/** A failure that says nothing about MLX and the model: an engine not up yet, llama.cpp busy with another model. */
export function transientMeasureError(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string } } | null)?.cause?.code ?? ''
  const message = error instanceof Error ? error.message : String(error)
  return /fetch failed|ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|not the loaded chat model|not running|timed? ?out|aborted/i.test(
    `${message} ${cause}`
  )
}

/**
 * Why the installed mlx-lm cannot load this MLX folder, read from files alone so nothing is loaded: its
 * config.json names a model_type that mlx-lm has no model file for (nor maps to one in MODEL_REMAPPING).
 * Undefined when it can, or when either side cannot be read: then the measure decides.
 */
export function mlxLmLacks(folder: string, mlxLm: string | undefined): string | undefined {
  if (!mlxLm) return undefined
  let type: unknown
  try {
    type = (
      JSON.parse(fs.readFileSync(path.join(folder, 'config.json'), 'utf8')) as {
        model_type?: unknown
      }
    ).model_type
  } catch {
    return undefined
  }
  if (typeof type !== 'string' || !/^[\w.-]+$/.test(type)) return undefined
  if (fs.existsSync(path.join(mlxLm, 'models', `${type}.py`))) return undefined
  try {
    const utils = fs.readFileSync(path.join(mlxLm, 'utils.py'), 'utf8')
    if (new RegExp(`["']${type.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')}["']\\s*:`).test(utils))
      return undefined
  } catch {
    // No utils.py to read: the model file alone decides.
  }
  if (!fs.existsSync(path.join(mlxLm, 'models'))) return undefined
  const info = fs
    .readdirSync(path.dirname(mlxLm))
    .map((name) => /^mlx_lm-(.+)\.dist-info$/.exec(name)?.[1])
    .find(Boolean)
  return info ? `mlx-lm ${info} has no ${type}` : `mlx-lm has no ${type}`
}

/** The installed models as the router needs them: each GGUF chat model's shape, and each MLX folder's. */
export interface InstalledForms {
  gguf: readonly { id: string; shape: ModelShape | null }[]
  mlx: readonly { id: string; shape: ModelShape | null }[]
}

/** The pair a model belongs to, from either side; undefined when it is installed in one form only. */
export function twinOf(
  model: string,
  forms: InstalledForms
): { gguf: string; mlx: string } | undefined {
  const mlx = forms.mlx.find(({ id }) => id === model)
  const gguf = forms.gguf.find(({ id }) => id === model)
  const shape = (mlx ?? gguf)?.shape
  if (!shape) return undefined
  const other = mlx
    ? forms.gguf.find((entry) => entry.shape && sameModel(entry.shape, shape))
    : forms.mlx.find((entry) => entry.shape && sameModel(shape, entry.shape))
  if (!other) return undefined
  return mlx ? { gguf: other.id, mlx: mlx.id } : { gguf: gguf!.id, mlx: other.id }
}

/** The choices measured on this computer, kept in one file; each pair is measured once, in the background. */
export class MlxChoices {
  private readonly measuring = new Set<string>()
  /** Measures started per pair this session: a transient failure is tried once more, then left. */
  private readonly tries = new Map<string, number>()

  constructor(
    private readonly file: string,
    /** Runs the checks on one engine with one model. */
    private readonly measure: (engine: 'mlx' | 'llamacpp', model: string) => Promise<EngineMeasure>,
    /** Why MLX cannot load this MLX model here, known from its files without loading it (mlxLmLacks). */
    private readonly unsupported: (mlx: string) => string | undefined = () => undefined
  ) {}

  private read(): Record<string, MlxChoice> {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8')) as Record<string, MlxChoice>
    } catch {
      return {}
    }
  }

  /** What runs this model now: MLX only once it has won; llama.cpp until then, and wherever MLX cannot run it. */
  choice(model: string, forms: InstalledForms): MlxChoice | undefined {
    const pair = twinOf(model, forms)
    if (!pair) return undefined
    const known = this.read()[`${pair.gguf}|${pair.mlx}`]
    if (known?.measured || known?.failed) return known
    return { ...pair, use: 'llamacpp' }
  }

  /**
   * After a reply: measures the model's pair in the background if nothing is known of it yet. Started after a
   * reply, not as the request arrives, so llama.cpp has the model loaded and answering when the measure asks.
   */
  replied(model: string, forms: InstalledForms): void {
    const pair = twinOf(model, forms)
    if (!pair) return
    const key = `${pair.gguf}|${pair.mlx}`
    const known = this.read()[key]
    const tries = this.tries.get(key) ?? 0
    if (known?.measured || known?.failed || this.measuring.has(key) || tries >= 2) return
    this.measuring.add(key)
    this.tries.set(key, tries + 1)
    void this.run(key, pair).finally(() => this.measuring.delete(key))
  }

  /**
   * Measures both engines on the same questions and keeps what it found. When MLX itself cannot run the model
   * (mlx-lm lacks its kind, or its engine fails on it), that is kept too, so the copy is never loaded again. A
   * failure that says nothing about the model (an engine not up yet) keeps nothing and is tried again later.
   */
  async run(key: string, pair: { gguf: string; mlx: string }): Promise<MlxChoice | undefined> {
    const lacks = this.unsupported(pair.mlx)
    if (lacks)
      return this.keep(key, { ...pair, use: 'llamacpp', failed: { reason: lacks, at: Date.now() } })
    let llamacpp: EngineMeasure
    try {
      llamacpp = await this.measure('llamacpp', pair.gguf)
    } catch (error) {
      console.warn('[mlx-choice] could not measure', key, 'on llama.cpp; tried again later:', error)
      return undefined
    }
    let mlx: EngineMeasure
    try {
      mlx = await this.measure('mlx', pair.mlx)
    } catch (error) {
      if (transientMeasureError(error)) {
        console.warn('[mlx-choice] could not measure', key, 'on MLX; tried again later:', error)
        return undefined
      }
      const reason = `MLX could not run ${pair.mlx}: ${error instanceof Error ? error.message : String(error)}`
      return this.keep(key, { ...pair, use: 'llamacpp', failed: { reason, at: Date.now() } })
    }
    return this.keep(key, {
      ...pair,
      use: mlxWins(mlx, llamacpp) ? 'mlx' : 'llamacpp',
      measured: { mlx, llamacpp, at: Date.now() }
    })
  }

  private keep(key: string, found: MlxChoice): MlxChoice {
    if (found.failed) console.warn('[mlx-choice]', key, 'stays on llama.cpp:', found.failed.reason)
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    fs.writeFileSync(this.file, `${JSON.stringify({ ...this.read(), [key]: found }, null, 2)}\n`)
    return found
  }
}
