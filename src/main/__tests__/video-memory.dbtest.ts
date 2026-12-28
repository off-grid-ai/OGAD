import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

describe('video memory mode', () => {
  let dataDir: string
  const previousDataDir = process.env.OFFGRID_DATA_DIR

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-video-memory-'))
    process.env.OFFGRID_DATA_DIR = dataDir
    vi.resetModules()
  })

  afterEach(() => {
    if (previousDataDir === undefined) delete process.env.OFFGRID_DATA_DIR
    else process.env.OFFGRID_DATA_DIR = previousDataDir
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  it('lets a GPU that clearly fits a clip skip the memory savings until the person chooses them', async () => {
    const { getVideoMemoryMode, setVideoMemoryMode } = await import('../video-memory')
    expect(getVideoMemoryMode()).toBe('fit')
    setVideoMemoryMode('save')
    expect(getVideoMemoryMode()).toBe('save')
  })

  it('skips them only when free CUDA memory clearly holds the clip', async () => {
    const { videoFitsGpu } = await import('../video-memory')
    const { cudaVramMB } = await import('../llm/vram-probe')
    // A tiny clip fits wherever nvidia-smi reports a GPU; one larger than any card never does.
    expect(videoFitsGpu('cuda', false, 1)).toBe(cudaVramMB() !== null)
    expect(videoFitsGpu('cuda', false, 10_000_000)).toBe(false)
  })

  it('never skips them off CUDA or on the CPU rung', async () => {
    const { videoFitsGpu } = await import('../video-memory')
    expect(videoFitsGpu('metal', false, 1000)).toBe(false)
    expect(videoFitsGpu('cuda', true, 1000)).toBe(false)
  })
})
