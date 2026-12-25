// Integration test for the main-side vision guard (D16) — REAL toolChat + REAL
// LLMService (fake llama socket) + REAL llm.hasVision() driven by a REAL active-model.json
// + a REAL mmproj file on disk. Faked only at true boundaries: the engine socket + Electron's
// dir. No hasVision mock — the guard's single source of truth (the active model's projector)
// is exercised for real, and we assert the terminal artifact: whether the image data URL
// actually reaches the model in the request payload.
import { describe, it, expect, afterAll, beforeAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { startFakeLlamaServer, type FakeLlamaServer } from './harness/fake-llama-server'

// Embeddings are not under test: use only what is on disk instead of downloading the model.
process.env.OFFGRID_EMBEDDINGS_OFFLINE = '1'
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-vision-it-'))
vi.mock('electron', () => ({
  app: { getPath: () => TMP_DIR, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString()
  }
}))

import { toolChat } from '../tools'
import { llm } from '../llm'
import { modelsDir } from '../runtime-env'

let fake: FakeLlamaServer
let imgPath: string
let largeImgPath: string
let activeModelFile: string
let mmprojFile: string
// The app loads a vision file only when it is complete: the GGUF header and at least the smallest size.
const COMPLETE_GGUF = Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(2044)])

beforeAll(async () => {
  fake = await startFakeLlamaServer()
  const svc = llm as unknown as { port: number; initialized: boolean; paused: boolean }
  svc.port = fake.port
  svc.initialized = true
  svc.paused = false
  fs.mkdirSync(modelsDir(), { recursive: true })
  activeModelFile = path.join(modelsDir(), 'active-model.json')
  mmprojFile = path.join(modelsDir(), 'mmproj.gguf')
  // A real (tiny) image file the guard reads + base64-embeds when vision is on.
  imgPath = path.join(TMP_DIR, 'shot.png')
  fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47])) // PNG magic bytes
  largeImgPath = path.join(TMP_DIR, 'large-shot.png')
  fs.writeFileSync(
    largeImgPath,
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(320_000)])
  )
})
beforeEach(() => {
  fake.reset()
  // Reset the active-model selection each test; the specific test sets what it needs.
  try {
    fs.rmSync(activeModelFile)
  } catch {
    /* absent */
  }
  try {
    fs.rmSync(mmprojFile)
  } catch {
    /* absent */
  }
})
afterAll(async () => {
  await fake.close()
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
})

describe('vision guard (D16) — real hasVision() drives image embedding', () => {
  it('does NOT embed the image when the active model has NO vision projector', async () => {
    // active-model.json with no mmproj -> resolveModel sets mmProjPath '' -> hasVision() false.
    fs.writeFileSync(activeModelFile, JSON.stringify({ primary: 'text-model.gguf' }))
    fake.enqueue({ content: 'ok' })
    await toolChat('describe this', [], { images: [imgPath] })
    const body = JSON.stringify(fake.requests[0]?.messages ?? [])
    expect(body).not.toContain('data:image') // attachment dropped for a text-only model
  })

  it('embeds the image when the active model HAS a vision projector present on disk', async () => {
    // A real mmproj file + active-model.json referencing it -> hasVision() true.
    fs.writeFileSync(mmprojFile, COMPLETE_GGUF)
    fs.writeFileSync(
      activeModelFile,
      JSON.stringify({ primary: 'vision-model.gguf', mmproj: 'mmproj.gguf' })
    )
    fake.enqueue({ content: 'A cat.' })
    const r = await toolChat('describe this', [], { images: [imgPath] })
    const body = JSON.stringify(fake.requests[0]?.messages ?? [])
    expect(body).toContain('data:image') // the attachment reached the vision model
    expect(r.answer).toBe('A cat.')
  })

  it('does not count base64 image bytes as text context', async () => {
    fs.writeFileSync(mmprojFile, COMPLETE_GGUF)
    fs.writeFileSync(
      activeModelFile,
      JSON.stringify({ primary: 'vision-model.gguf', mmproj: 'mmproj.gguf' })
    )
    fake.enqueue({ content: 'A sequence diagram.' })

    const result = await toolChat('describe this', [], { images: [largeImgPath] })

    expect(fake.requests).toHaveLength(1)
    expect(result.answer).toBe('A sequence diagram.')
    expect(result.answer).not.toBe('Context is full.')
  })
})
