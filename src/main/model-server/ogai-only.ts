// The kinds of /v1/run work the app has no path of its own for: picking a label, and reading the words on a page.
// OGAI-E does them from start to end. A label is picked by this computer's chat model, which the app keeps loaded.
import type http from 'node:http'
import type { EngineType } from '@offgrid/models'
import { llm } from '../llm'
import { CHAT_JOB, modalityQueue } from '../modality-queue/queue'
import { errBody, noModelInstalled } from './errors'
import { runWhole } from './run-whole'

export type OgaiRequest = {
  type: EngineType
  model: string
  input: Record<string, unknown>
} & Partial<Record<'engine' | 'device' | 'provider', unknown>>

interface Refusal {
  status: number
  body: unknown
}

const refusal = (status: number, message: string, type?: string): Refusal => ({
  status,
  body: errBody(message, type)
})

/** Loads the chat model asked for, or the one in use, and gives its name in OGAI-E, so it is never loaded twice. */
async function chatModelOnOgai(
  asked: string,
  suggested: () => Promise<string | null>
): Promise<string | Refusal> {
  const { listInstalled, loadLocalChatModelForRequest } = await import('../models-manager')
  if (asked && !(await listInstalled()).includes(asked))
    return refusal(404, `The model ${asked} is not on this computer.`, 'model_not_found')
  if (asked && llm.activeModelInfo()?.id !== asked) {
    const loaded = await loadLocalChatModelForRequest(asked)
    if (!loaded.success) return refusal(400, loaded.error ?? 'Model could not be selected.')
  }
  if (!llm.modelsExist()) return noModelInstalled('chat', await suggested())
  await llm.init()
  const name = (await llm.loadedAt())?.model
  return (
    name ?? refusal(422, 'The chat model in use can not pick a label. Name another in "model".')
  )
}

/** Who speaks when is a label too, and its model comes with OGAI-E. */
const asksForSpeakers = ({ model, input }: OgaiRequest): boolean =>
  model === 'speakers' || (!model && input.audio !== undefined)

export async function runOnOgai(
  request: OgaiRequest,
  res: http.ServerResponse,
  suggested: () => Promise<string | null>
): Promise<void> {
  const run = async (model: string): Promise<void> => {
    await runWhole({ ...request, model }, res, { canMove: false })
  }
  if (request.type !== 'label' || asksForSpeakers(request)) return run(request.model)
  // One that left while it waited its turn loads nothing.
  const abandoned = (): boolean => res.destroyed
  await modalityQueue.run({ ...CHAT_JOB, abandoned }, async () => {
    const model = await chatModelOnOgai(request.model, suggested)
    if (abandoned()) return
    if (typeof model === 'string') return run(model)
    res.writeHead(model.status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(model.body))
  })
}
