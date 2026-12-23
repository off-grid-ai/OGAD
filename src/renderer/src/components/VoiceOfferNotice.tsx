import { useEffect } from 'react'
import { useToast } from '../hooks/useToast'

const megabytes = (bytes: number): string => `${Math.max(1, Math.round(bytes / 1_000_000))} MB`

/**
 * A reply came in a language whose voice is not downloaded yet, so it was spoken in the usual voice.
 * Offers that language's voice; nothing downloads until the person says so (Mac, 9 Dec 2026).
 */
export function VoiceOfferNotice(): null {
  const { showToast } = useToast()
  useEffect(
    () =>
      window.api.onTtsVoiceOffer((offer) =>
        showToast({
          message: `Hear ${offer.languageLabel} replies in a ${offer.languageLabel} voice (${megabytes(offer.bytes)}).`,
          tone: 'neutral',
          actionLabel: 'Download',
          durationMs: 15_000,
          onAction: () => {
            window.api.prepareTtsVoice(offer.id).then(
              () =>
                showToast({
                  message: `${offer.languageLabel} voice ready. The next ${offer.languageLabel} reply uses it.`,
                  tone: 'success'
                }),
              () =>
                showToast({
                  message: `The ${offer.languageLabel} voice didn't download. Try again from Settings → Voice.`,
                  tone: 'error',
                  code: 'tts_voice_offer_download'
                })
            )
          }
        })
      ),
    [showToast]
  )
  return null
}
