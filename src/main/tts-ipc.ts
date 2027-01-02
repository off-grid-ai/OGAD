import { BrowserWindow, ipcMain } from 'electron'
import { getSetting } from './database'
import { sampleProgressRate, type ProgressRateSample } from '@offgrid/ui'

/** Register the complete renderer-to-TTS contract in one place. The renderer sends text and an
 * optional voice; this owner resolves the persisted fallback and delegates synthesis to the active
 * TTS service. Keeping that composition out of the general IPC registry makes it independently
 * testable without duplicating voice-selection rules in a caller. */
/** Voices already offered for download this run: a declined offer does not come back per reply. */
const offeredVoices = new Set<string>()

/** Replies being spoken that the person can still stop, by the key the renderer gave them. */
const speaking = new Map<string, AbortController>()

export function setupTtsIpc(): void {
  const progressSender = (event: Electron.IpcMainInvokeEvent) => {
    let sample: ProgressRateSample | undefined
    return (progress: import('./voices/voice-files').VoiceDownload): void => {
      if (event.sender.isDestroyed()) return
      const measured = sampleProgressRate(sample, {
        currentBytes: progress.downloadedBytes,
        sampledAtMs: Date.now()
      })
      sample = measured.sample
      event.sender.send('tts:voice-progress', {
        voiceId: progress.voiceId,
        progress: progress.percentage,
        downloadedBytes: progress.downloadedBytes,
        totalBytes: progress.totalBytes,
        bytesPerSecond: measured.bytesPerSecond,
        currentAsset: progress.currentAsset
      })
    }
  }

  // Parakeet is offered only where the engines can hear with it.
  ipcMain.handle('transcription:parakeet-available', async () =>
    (await import('./transcription/catalog-speech-model')).parakeetInstalled()
  )
  // A recording Whisper transcribed because Parakeet or Qwen3-ASR failed on it: every window
  // tells the person.
  void import('./transcription/fallback-notice').then(({ onTranscriptionFallback }) =>
    onTranscriptionFallback((notice) => {
      for (const window of BrowserWindow.getAllWindows())
        if (!window.isDestroyed()) window.webContents.send('transcription:fallback', notice)
    })
  )
  ipcMain.handle('tts:voices', async () => {
    const { listVoiceCatalog } = await import('./tts')
    try {
      return await listVoiceCatalog()
    } catch (error) {
      console.error('[tts] voices failed', error)
      const { getActiveRemoteVisionServerForModality } =
        await import('./vision/remote-vision-server')
      if (getActiveRemoteVisionServerForModality('voice')?.provider === 'openrouter') throw error
      return []
    }
  })

  ipcMain.handle('tts:prepare-voice', async (event, voice: string) => {
    const { prepareVoiceAssets } = await import('./tts')
    await prepareVoiceAssets(voice, progressSender(event))
    return { ready: true }
  })

  // `passKey`: the renderer wants each finished pass of a long reply as it is ready
  // ('tts:speech-pass'), so it can start playing before the whole clip is made.
  // `stopKey`: 'tts:stop' with the same key ends it, also while it waits for its turn or its voice.
  ipcMain.on('tts:stop', (_event, stopKey: string) => speaking.get(stopKey)?.abort())
  ipcMain.handle(
    'tts:speak',
    async (event, text: string, voice?: string, passKey?: string, stopKey?: string) => {
      const stop = new AbortController()
      if (stopKey) speaking.set(stopKey, stop)
      try {
        return await speakReply(event, text, voice, passKey, stop.signal)
      } finally {
        if (stopKey) speaking.delete(stopKey)
      }
    }
  )

  async function speakReply(
    event: Electron.IpcMainInvokeEvent,
    text: string,
    voice: string | undefined,
    passKey: string | undefined,
    signal: AbortSignal
  ): Promise<{ dataUrl: string }> {
    const { synthesize, replyVoice } = await import('./tts')
    const { getActiveRemoteVisionServerForModality } = await import('./vision/remote-vision-server')
    const remote = getActiveRemoteVisionServerForModality('voice')
    let chosenVoice = voice
    if (!remote) {
      try {
        // A voice that speaks the reply's language: the person's pick when it does, else the app
        // language's voice, else the first voice of that language. One not downloaded yet is
        // offered once a run, never fetched unasked.
        const choice = await replyVoice(
          text,
          voice || getSetting<string>('ttsVoice', '') || undefined,
          getSetting<string>('appLanguage', 'en')
        )
        chosenVoice = choice.voice
        if (choice.offer && !offeredVoices.has(choice.offer.id) && !event.sender.isDestroyed()) {
          offeredVoices.add(choice.offer.id)
          event.sender.send('tts:voice-offer', choice.offer)
        }
      } catch (error) {
        // synthesize owns the default voice when the reply's voice cannot be worked out.
        console.warn('[tts] reply voice failed', error)
      }
    }
    return synthesize(text, chosenVoice, progressSender(event), {
      signal,
      onPass: passKey
        ? (pass) => {
            if (!event.sender.isDestroyed())
              event.sender.send('tts:speech-pass', { key: passKey, ...pass })
          }
        : undefined
    })
  }
}
