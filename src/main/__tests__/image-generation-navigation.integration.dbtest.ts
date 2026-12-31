/**
 * User journey: start an image, navigate away (detach the first renderer observer),
 * return (attach a second observer), and receive the same main-owned job/result.
 * Production image job service, imagegen, modality queue, settings, and filesystem
 * stay real. Only the native sd-server program is controlled.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { chatAnsweredBy } from './harness/fake-llama-engine'
import { startFakeLlamaServer } from './harness/fake-llama-server'
import { installFakePainter, PICTURE_PNG_BASE64 as PNG_BASE64 } from './harness/fake-picture'

const fixture = (() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-image-navigation-'))
  return {
    root,
    dataDir: path.join(root, 'data'),
    binDir: path.join(root, 'bin')
  }
})()

vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dataDir,
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getVersion: () => 'test'
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))

const IMAGE_MODEL = 'navigation-image-fixture.safetensors'
const CONVERSATION_ID = '11111111-1111-4111-8111-111111111111'
const MESSAGE_ID = '22222222-2222-4222-8222-222222222222'
const INIT_IMAGE = path.join(fixture.dataDir, 'comic-hero.png')

let jobs: typeof import('../imagegen/job-service').imageGenerationJobs

beforeAll(async () => {
  process.env.OFFGRID_DATA_DIR = fixture.dataDir
  process.env.OFFGRID_BIN_DIR = fixture.binDir
  const models = path.join(fixture.dataDir, 'models')
  fs.mkdirSync(models, { recursive: true })
  fs.writeFileSync(path.join(models, IMAGE_MODEL), 'image checkpoint')

  installFakePainter(fixture.binDir, { draws: '() => ({ after: 350 })' })

  const database = await import('../database')
  database.saveSetting('enhanceImagePrompts', false)
  database.saveSetting('imageParams', {
    [IMAGE_MODEL]: { size: 512, steps: 4 }
  })
  fs.writeFileSync(INIT_IMAGE, Buffer.from(PNG_BASE64, 'base64'))
  jobs = (await import('../imagegen/job-service')).imageGenerationJobs
})

afterAll(async () => {
  await (await import('../ogai')).stopOgai()
  const { getDB } = await import('../database')
  if (getDB().open) getDB().close()
  delete process.env.OFFGRID_DATA_DIR
  delete process.env.OFFGRID_BIN_DIR
  delete process.env.OFFGRID_RESOURCE_DIR
  fs.rmSync(fixture.root, { recursive: true, force: true })
})

describe('image generation across feature navigation', () => {
  it('continues one native job while observers detach and reattach', async () => {
    const firstScreen: string[] = []
    const returnedScreen: string[] = []
    const detachFirst = jobs.onChange((job) => firstScreen.push(job.phase))

    const generation = jobs.start({
      prompt: 'A green cabin rendered while navigating',
      model: IMAGE_MODEL,
      conversationId: CONVERSATION_ID,
      projectId: 'project-navigation',
      seed: 91,
      initImage: INIT_IMAGE
    })
    expect(jobs.status()).toMatchObject({
      phase: 'running',
      conversationId: CONVERSATION_ID,
      projectId: 'project-navigation'
    })

    detachFirst()
    const detachReturned = jobs.onChange((job) => returnedScreen.push(job.phase))
    expect(jobs.status().phase).toBe('running')

    const image = await generation
    expect(image.dataUrl).toBe(`data:image/png;base64,${PNG_BASE64}`)
    expect(image).toMatchObject({ width: 512, height: 512, steps: 4 })
    expect(firstScreen).not.toContain('succeeded')
    expect(returnedScreen).toContain('succeeded')
    expect(jobs.status()).toMatchObject({
      phase: 'succeeded',
      conversationId: CONVERSATION_ID,
      outputPath: image.path
    })
    expect(JSON.parse(fs.readFileSync(`${image.path}.json`, 'utf8'))).toMatchObject({
      syncId: image.syncId,
      conversationId: CONVERSATION_ID
    })

    const refreshed: string[] = []
    const detachRefresh = jobs.onConversationUpdated((conversationId) =>
      refreshed.push(conversationId)
    )
    const { addRagMessage, createRagConversation } = await import('../database')
    createRagConversation(CONVERSATION_ID, 'Navigation image')
    addRagMessage(CONVERSATION_ID, 'assistant', 'Generated image', undefined, MESSAGE_ID)
    expect(jobs.acknowledgeConversation(CONVERSATION_ID, MESSAGE_ID)).toBe(true)
    expect(refreshed).toEqual([CONVERSATION_ID])
    detachRefresh()
    detachReturned()
  }, 15_000)

  it('Stop while the wording is still being improved means no picture, and the next one draws', async () => {
    const chat = await startFakeLlamaServer()
    await chatAnsweredBy(chat.port)
    const folder = path.join(fixture.dataDir, 'generated-images')
    fs.mkdirSync(folder, { recursive: true })
    const pictures = (): string[] => fs.readdirSync(folder).filter((name) => name.endsWith('.png'))
    try {
      const before = pictures()
      // The wording starts to arrive and is still coming when the person presses Stop.
      chat.enqueue({ content: 'A red ball in soft morning light', hold: true })
      const stopped = jobs
        .start({ prompt: 'A red ball', model: IMAGE_MODEL, enhancePrompt: true })
        .catch((error: Error) => error)
      await vi.waitFor(() => expect(jobs.status().enhancedPrompt).toContain('red ball'), 5_000)
      expect(jobs.cancel()).toBe(true)

      expect(await stopped).toMatchObject({ message: 'Image generation cancelled.' })
      expect(jobs.status().phase).toBe('cancelled')
      expect(pictures()).toEqual(before)

      const next = await jobs.start({ prompt: 'A blue ball', model: IMAGE_MODEL })
      expect(next.dataUrl).toBe(`data:image/png;base64,${PNG_BASE64}`)
    } finally {
      await chat.close()
    }
  }, 20_000)

  it('edits with the complete Qwen-Image 2.1 stack on the local image runner', async () => {
    const { generateImage } = await import('../imagegen')
    const modelDir = path.join(fixture.dataDir, 'models')
    const model = 'Qwen-Image-2-1-Q8_0.gguf'
    const encoder = 'Qwen3VL-8B-Instruct-Q4_K_M.gguf'
    const projector = 'mmproj-Qwen3VL-8B-Instruct-F16.gguf'
    const vae = 'qwen_image_2.1_vae.safetensors'
    const companions = [model, encoder, projector, vae].map((name) => path.join(modelDir, name))
    const request = {
      prompt: 'Keep the subject and make the background blue',
      model,
      initImage: INIT_IMAGE,
      enhancePrompt: false,
      width: 512,
      height: 512,
      steps: 4
    }
    fs.writeFileSync(companions[0]!, 'GGUF image fixture')

    try {
      await expect(generateImage(request)).rejects.toThrow('Qwen-Image 2.1 text encoder')
      fs.writeFileSync(companions[1]!, 'GGUF text fixture')
      fs.writeFileSync(companions[3]!, 'VAE fixture')
      await expect(generateImage(request)).rejects.toThrow('Qwen-Image 2.1 vision projector')
      fs.writeFileSync(companions[2]!, 'GGUF projector fixture')

      const image = await generateImage(request)
      expect(image.dataUrl).toBe(`data:image/png;base64,${PNG_BASE64}`)
      expect(image.model).toBe(model)
    } finally {
      for (const companion of companions) fs.rmSync(companion, { force: true })
    }
  }, 15_000)
})
