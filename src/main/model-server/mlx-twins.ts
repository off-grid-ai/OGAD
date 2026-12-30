// The router's view of chat models installed both as a GGUF and as an MLX folder, and the measure that decides
// which engine runs them here (mlx-choice.ts holds the rules).
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { llm } from '../llm'
import {
  ggufShape,
  MLX_CHECKS,
  MlxChoices,
  mlxLmLacks,
  mlxShape,
  type EngineMeasure,
  type InstalledForms,
  type ModelShape
} from './mlx-choice'
import { readGgufHeaderValues } from '../models/gguf-metadata'
import { extraEngineModels } from './lemonade-process'
import type { LemonadeHost } from './lemonade-host'

/** Shapes read once per file and its modification time: the router asks on every request. */
const shapes = new Map<string, ModelShape | null>()
function cachedShape(file: string, read: () => ModelShape | null): ModelShape | null {
  let key: string
  try {
    key = `${file}:${fs.statSync(file).mtimeMs}`
  } catch {
    return null
  }
  if (!shapes.has(key)) shapes.set(key, read())
  return shapes.get(key) ?? null
}

/** Each installed MLX model's folder, by id, as the last read of the installed forms found it. */
const mlxFolders = new Map<string, string>()

/** The installed chat models in both forms. */
async function installedForms(): Promise<InstalledForms> {
  const { getTransferableModel, listInstalled } = await import('../models-manager')
  const models = await Promise.all((await listInstalled()).map((id) => getTransferableModel(id)))
  const gguf = models.flatMap((model) => {
    if (!model || (model.kind !== 'text' && model.kind !== 'vision')) return []
    const main = model.files.find(
      (file) => file.name.endsWith('.gguf') && !/mmproj/i.test(file.name)
    )
    if (!main) return []
    return [
      {
        id: model.id,
        shape: cachedShape(main.path, () =>
          // Its own name, its file's, its catalog name and repo: any may be the one its MLX copy shares.
          ggufShape(
            readGgufHeaderValues(main.path, fs),
            main.name,
            model.name,
            model.id
              .replace(/^local:/, '')
              .split('/')
              .pop()
          )
        )
      }
    ]
  })
  const mlx = extraEngineModels(llm.getModelsDir())
    .filter(({ recipe }) => recipe === 'mlx')
    .map(({ id, files }) => {
      const folder = files[0]!.path
      mlxFolders.set(id, folder)
      return { id, shape: cachedShape(path.join(folder, 'config.json'), () => mlxShape(folder)) }
    })
  return { gguf, mlx }
}

/** A realistic turn after the checks: about 200 tokens to read and a reply long enough to fill 200 tokens. */
const TURN_PROMPT = [
  'Here are my notes from this morning. The team met at nine to plan the spring release of the',
  'garden app. Priya said the photo upload still fails on slow connections and wants it retried',
  'three times before the user sees an error. Tom thinks the onboarding has too many screens and',
  'proposed cutting it from five to two, keeping only the plant picker and the reminder time.',
  'Sara reported that support tickets doubled after the last update, mostly about reminders',
  'arriving an hour late after the clocks changed. We agreed to fix the reminder bug first, then',
  'the upload retry, and to test the shorter onboarding with ten users before deciding. Budget is',
  'fixed, the release date is the second week of April, and nobody can take leave in March.',
  'Write a full status update for the wider company from these notes, in plain sentences, covering',
  'every decision, owner and date, and what customers will notice.'
].join(' ')
const TURN_TOKENS = 200

/** One chat, the way both engines take it: no thinking, the same answer every time. */
async function chatOnce(
  url: string,
  key: string | undefined,
  model: string,
  question: string,
  maxTokens: number
): Promise<{ text: string; tokens: number; seconds: number }> {
  const started = performance.now()
  const reply = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(key ? { authorization: `Bearer ${key}` } : {})
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: question }],
      max_tokens: maxTokens,
      temperature: 0,
      chat_template_kwargs: { enable_thinking: false }
    })
  })
  const body = (await reply.json()) as {
    choices?: { message?: { content?: string; reasoning_content?: string } }[]
    usage?: { completion_tokens?: number }
    error?: { message?: string }
  }
  if (!reply.ok) throw new Error(body.error?.message ?? `HTTP ${reply.status}`)
  const message = body.choices?.[0]?.message
  return {
    text: `${message?.reasoning_content ?? ''} ${message?.content ?? ''}`,
    tokens: body.usage?.completion_tokens ?? 0,
    seconds: (performance.now() - started) / 1000
  }
}

/** Runs the checks on one engine. llama.cpp is measured only on the model it has loaded, so nothing reloads. */
async function measureOn(
  engine: 'mlx' | 'llamacpp',
  model: string,
  host: () => Promise<LemonadeHost | undefined>
): Promise<EngineMeasure> {
  let url: string
  let key: string | undefined
  let named = model
  if (engine === 'mlx') {
    const api = await host()
    if (!api) throw new Error('The engine API is not running.')
    url = `${api.url}/api/v1/chat/completions`
    key = api.key
  } else {
    if (llm.activeModelInfo()?.id !== model)
      throw new Error(`${model} is not the loaded chat model.`)
    const at = await llm.loadedAt()
    if (!at) throw new Error(`${model} is not loaded.`)
    url = `http://127.0.0.1:${at.port}${at.base}/chat/completions`
    key = at.key
    named = at.model ?? model
  }
  const right: boolean[] = []
  for (const { question, answer } of MLX_CHECKS)
    right.push(answer.test((await chatOnce(url, key, named, question, 64)).text))
  const turn = await chatOnce(url, key, named, TURN_PROMPT, TURN_TOKENS)
  return { right, turnSeconds: turn.seconds, replyTokens: turn.tokens }
}

let choices: MlxChoices | undefined
/** The installed forms, read again at most this often: the router asks on every request. */
const FORMS_FRESH_MS = 10_000
let forms: { at: number; read: Promise<InstalledForms> } | undefined

/** What the router asks about a model installed in both forms: which engine runs it, and a reply it had. */
export interface MlxRouting {
  mlxChoice: (model: string) => ReturnType<MlxChoices['choice']>
  mlxReplied: (model: string) => void
}

/** Which engine runs this chat model here, when it is installed in both forms; `mlxLm` is the installed mlx-lm. */
export async function mlxChoiceFor(
  host: () => Promise<LemonadeHost | undefined>,
  mlxLm: () => string | undefined
): Promise<MlxRouting> {
  choices ??= new MlxChoices(
    path.join(app.getPath('userData'), 'mlx-choices.json'),
    (engine, model) => measureOn(engine, model, host),
    (mlx) => {
      const folder = mlxFolders.get(mlx)
      return folder ? mlxLmLacks(folder, mlxLm()) : undefined
    }
  )
  if (!forms || Date.now() - forms.at > FORMS_FRESH_MS)
    forms = { at: Date.now(), read: installedForms() }
  const now = await forms.read
  const known = choices
  return {
    mlxChoice: (model) => known.choice(model, now),
    mlxReplied: (model) => known.replied(model, now)
  }
}
