// The command line of our Core ML picture helper. No fs or spawn: imagegen/coreml.ts runs it.

export interface CoreMLArgsInput {
  model: string
  prompt: string
  outPath: string
  steps?: number
  seed: number
  negativePrompt?: string
}

/** Core ML (ANE) helper — directory model, prompt to PNG. No preview file. */
export function buildCoreMLArgs(i: CoreMLArgsInput): string[] {
  const args = [
    '--model',
    i.model,
    '--prompt',
    i.prompt,
    '--output',
    i.outPath,
    '--steps',
    String(i.steps ?? 16),
    '--seed',
    String(i.seed)
  ]
  const neg = i.negativePrompt?.trim()
  if (neg) args.push('--negative', neg)
  return args
}
