// The one owner of "Get faster answers": offers it when OGAI-E says this model gets faster on this computer, switches
// it on, times it on the person's own answers, and switches it off again when it did not help. What it switches is the
// chat engine's own setting, so the settings panel always shows the truth.
import fs from 'node:fs'
import path from 'node:path'
import { ipcMain, BrowserWindow } from 'electron'
import { fasterAnswers, type FasterAnswers } from '@ogai/sdk'
import { machineProfile } from './best-settings'
import { getSetting, saveSetting } from './database'
import { llm } from './llm'
import { resolveModelReference } from './model-paths'
import {
  desktopCatalog,
  downloadModel,
  getActiveModalities,
  getActiveModel
} from './models-manager'
import type { MachineProfile } from '../shared/best-settings'
import {
  canTime,
  judge,
  type FasterAnswersStatus,
  type TimedAnswer
} from '../shared/faster-answers'

/** What happened with the offer for one model file. */
interface Progress {
  /** Said "Not now", or closed the result. */
  closed?: boolean
  /** Their usual speed when they said "Not now", so Settings can offer it again later. */
  usual?: number
  /** Said yes; holds the speed of the answer they waited for. */
  before?: number
  /** On, with the speed of each answer since. */
  after?: number[]
  result?: { faster: boolean; percent: number }
}

const STATE_KEY = 'fasterAnswers'
const CHIP = { Metal: 'metal', CUDA: 'cuda', Vulkan: 'vulkan' } as const

const readAll = (): Record<string, Progress> => getSetting<Record<string, Progress>>(STATE_KEY, {})
const write = (model: string, progress: Progress): void =>
  saveSetting(STATE_KEY, { ...readAll(), [model]: progress }, { emitSync: false })

function fileSize(name: string): number {
  try {
    return fs.statSync(resolveModelReference(name)).size
  } catch {
    return 0
  }
}

/** The chip that writes the answers: the running engine's own word, as a computer with an NVIDIA card runs on Vulkan
 *  until the NVIDIA engine is on it. */
function deviceOf(machine: MachineProfile): { device: string; memory_bytes: number } {
  const running = llm.runtimeBackend().backend?.toLowerCase() ?? ''
  const device =
    ['metal', 'cuda', 'vulkan', 'cpu'].find((chip) => running.includes(chip)) ??
    (machine.gpu ? CHIP[machine.gpu] : 'cpu')
  const ownMemory = machine.platform === 'darwin' || device === 'cpu'
  return {
    device,
    memory_bytes: (ownMemory ? machine.totalRamGb : (machine.gpuMemoryGb ?? 0)) * 1024 ** 3
  }
}

function freeDiskBytes(): number | undefined {
  try {
    const stats = fs.statfsSync(llm.getModelsDir())
    return stats.bavail * stats.bsize
  } catch {
    return undefined
  }
}

interface Found {
  model: string
  faster: FasterAnswers
  /** Everything a yes would fetch, so the size on the card is the whole download. 0 when nothing is missing. */
  downloadBytes: number
}

/** What OGAI-E says would make the chat model in use faster here. Nothing for a model on another server. */
async function forThisModel(): Promise<Found | null> {
  const model = llm.localModelFile()
  const id = getActiveModel()
  if (!model || !id || getActiveModalities().text !== id) return null
  // Asked without the disk first, so the file's name is known before looking for it.
  const device = deviceOf(await machineProfile())
  const named = fasterAnswers(model, device)
  if (!named) return null
  if (fileSize(named.file.name) === named.file.size_bytes)
    return { model, faster: named, downloadBytes: 0 }
  // The app's own download brings the file only for a model whose entry lists it.
  const entry = (await desktopCatalog()).find((candidate) => candidate.id === id)
  if (!entry?.files.some((file) => file.name === named.file.name)) return null
  if (!fasterAnswers(model, { ...device, free_disk_bytes: freeDiskBytes() })) return null
  const missing = entry.files.filter((file) => fileSize(file.name) === 0)
  return {
    model,
    faster: named,
    downloadBytes:
      missing.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0) || named.file.size_bytes
  }
}

/** The file in the app's own folder. One in a folder the person added is theirs, so it is never offered for deletion. */
function ownFile(faster: FasterAnswers): string | null {
  const file = path.join(llm.getModelsDir(), faster.file.name)
  return fs.existsSync(file) ? file : null
}

let downloading: Promise<void> | null = null

const isOn = (faster: FasterAnswers): boolean => {
  const { speculativeDecoding, draftModel } = llm.getSettings()
  return speculativeDecoding === faster.kind && draftModel === faster.file.name
}

/** `again` is asked where the offer can be found after "Not now": Settings and the model's page. */
export async function fasterAnswersStatus(again = false): Promise<FasterAnswersStatus> {
  const found = await forThisModel()
  if (!found) return { phase: 'none' }
  const { model, faster, downloadBytes } = found
  const { closed, usual, before, after, result } = readAll()[model] ?? {}
  if (closed && !(again && usual !== undefined)) return { phase: 'none' }
  if (result)
    return result.faster
      ? { phase: 'faster', percent: result.percent }
      : { phase: 'not_faster', spaceBytes: ownFile(faster) ? faster.file.size_bytes : 0 }
  // Their own choice in Settings, on or any other kind, is left alone.
  if (after) return isOn(faster) ? { phase: 'trying' } : { phase: 'none' }
  if ((llm.getSettings().speculativeDecoding ?? 'off') !== 'off') return { phase: 'none' }
  if (before === undefined) return { phase: 'offer', downloadBytes }
  return downloadBytes === 0
    ? { phase: 'ready' }
    : { phase: 'getting', downloadBytes, active: downloading !== null }
}

/** They said yes, after an answer this fast. With no answer: yes after an earlier "Not now", or on with a stopped
 *  download. */
export async function acceptFasterAnswers(answer?: TimedAnswer): Promise<FasterAnswersStatus> {
  const found = await forThisModel()
  if (!found) return { phase: 'none' }
  const before = answer && canTime(answer) ? answer.tokensPerSecond : readAll()[found.model]?.usual
  if (before !== undefined) write(found.model, { before })
  if (readAll()[found.model]?.before !== undefined && found.downloadBytes > 0) {
    downloading ??= getFiles().finally(() => (downloading = null))
    await downloading
  }
  return fasterAnswersStatus()
}

async function getFiles(): Promise<void> {
  const id = getActiveModel()
  if (!id) return
  const done = await downloadModel(id, (progress) =>
    BrowserWindow.getAllWindows().forEach((window) =>
      window.webContents.send('model:download-progress', progress)
    )
  )
  // The card reads the state again: the file is missing, so it says the download stopped.
  if (!done.success) console.warn('[faster-answers] download stopped', done.error)
}

/** Switch it on. The chat calls this between answers, because the model loads again. */
export async function turnOnFasterAnswers(): Promise<FasterAnswersStatus> {
  const found = await forThisModel()
  const progress = found && readAll()[found.model]
  if (!found || found.downloadBytes > 0 || progress?.before === undefined || progress.after)
    return fasterAnswersStatus()
  const { kind, max, file } = found.faster
  if (kind !== 'dflash') return { phase: 'none' }
  try {
    await llm.setSettings({
      speculativeDecoding: kind,
      draftModel: file.name,
      speculativeDraftMax: max
    })
    write(found.model, { ...progress, after: [] })
  } catch (error) {
    // The engine is back on its last working settings. Not tried again.
    console.warn('[faster-answers] could not switch on', error)
    write(found.model, { ...progress, after: [], result: { faster: false, percent: 0 } })
  }
  return fasterAnswersStatus()
}

/** An answer finished while it was being tried: decide, and switch it off when it did not help. */
export async function timeFasterAnswer(answer: TimedAnswer): Promise<FasterAnswersStatus> {
  const found = await forThisModel()
  const progress = found && readAll()[found.model]
  if (
    !found ||
    !progress?.after ||
    !progress.before ||
    progress.result ||
    !canTime(answer) ||
    !isOn(found.faster)
  )
    return fasterAnswersStatus()
  const after = [...progress.after, answer.tokensPerSecond]
  const result = judge(progress.before, after) ?? undefined
  if (result && !result.faster) await turnOff()
  write(found.model, { ...progress, after, ...(result ? { result } : {}) })
  return fasterAnswersStatus()
}

const turnOff = (): Promise<void> =>
  llm.setSettings({ speculativeDecoding: 'off', draftModel: '', speculativeDraftMax: 0 })

/** Closed. An offer turned down comes with their usual speed. */
export async function closeFasterAnswers(answer?: TimedAnswer): Promise<FasterAnswersStatus> {
  const found = await forThisModel()
  if (found)
    write(found.model, {
      ...readAll()[found.model],
      closed: true,
      ...(answer && canTime(answer) ? { usual: answer.tokensPerSecond } : {})
    })
  return { phase: 'none' }
}

/** Delete the file, after it did not help and the person asked for the space back. */
export async function freeFasterAnswersSpace(): Promise<FasterAnswersStatus> {
  const found = await forThisModel()
  const file = found && ownFile(found.faster)
  if (file && readAll()[found.model]?.result?.faster === false && !isOn(found.faster))
    fs.rmSync(file, { force: true })
  return closeFasterAnswers()
}

export function registerFasterAnswersIpc(): void {
  ipcMain.handle('faster-answers:status', (_event, again?: boolean) => fasterAnswersStatus(again))
  ipcMain.handle('faster-answers:accept', (_event, answer?: TimedAnswer) =>
    acceptFasterAnswers(answer)
  )
  ipcMain.handle('faster-answers:turn-on', () => turnOnFasterAnswers())
  ipcMain.handle('faster-answers:time', (_event, answer: TimedAnswer) => timeFasterAnswer(answer))
  ipcMain.handle('faster-answers:close', (_event, answer?: TimedAnswer) =>
    closeFasterAnswers(answer)
  )
  ipcMain.handle('faster-answers:free-space', () => freeFasterAnswersSpace())
}
