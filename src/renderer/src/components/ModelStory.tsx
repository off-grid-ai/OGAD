import React, { useEffect, useMemo, useState } from 'react'
import { Button } from '@renderer/components/ui/button'
import { track } from '@renderer/lib/analytics'
import { deviceNoun } from '@renderer/lib/device'
import {
  findModelStory,
  givesGoodAnswers,
  HELPER_WORDS,
  modelStory,
  sizeExpectation,
  standingWords,
  type ModelStory as Story
} from '@offgrid/models'

/** The names answer at once; Hugging Face may trace a changed model to its original. */
function useModelStory(id: string, madeFrom?: string): Story {
  const [traced, setTraced] = useState<{ id: string; story: Story }>()
  const known = useMemo(() => modelStory(id, madeFrom), [id, madeFrom])
  useEffect(() => {
    if (known.kind !== 'unknown' || !id.includes('/')) return undefined
    let left = false
    findModelStory(id, madeFrom)
      .then((story) => {
        if (!left) setTraced({ id, story })
      })
      .catch(() => undefined)
    return () => {
      left = true
    }
  }, [id, madeFrom, known])
  return traced?.id === id ? traced.story : known
}

/**
 * What a chat model is like, before anyone downloads it: how good its answers are, whether this device runs a
 * smarter one, what it is good for and what to check. The phone app says the same words. A model we have not tried gets facts and no promises.
 */
export function ModelStory({
  id,
  madeFrom,
  readsPhotos,
  paramsBillion,
  description,
  smarter,
  bestHere
}: {
  id: string
  madeFrom?: string
  readsPhotos: boolean
  paramsBillion?: number
  /** What its maker or our catalog says about it. */
  description?: string
  /** This device's best model is smarter than this one: say so, one click from it. */
  smarter?: { id: string; name: string; onOpen: () => void }
  /** This is that best model. */
  bestHere?: boolean
}): React.JSX.Element {
  const story = useModelStory(id, madeFrom)
  const words = story.kind === 'unknown' ? undefined : HELPER_WORDS[story.level]
  const lead = 'text-neutral-100'
  // The offer shows only for a model we know.
  const offerFrom = story.kind === 'known' && smarter ? story.level : undefined
  useEffect(() => {
    if (offerFrom)
      track('step_up', { moment: 'model_page', action: 'shown', from_level: offerFrom })
  }, [offerFrom])
  return (
    <section
      aria-label="What it's like"
      className="space-y-2 text-xs leading-relaxed text-neutral-300"
    >
      {story.kind === 'known' && words && (
        <>
          <h3 className="text-base text-white">{words.name}</h3>
          <p>{words.expect}</p>
          {smarter && (
            <div className="space-y-2 pb-1">
              <p className={lead}>
                {standingWords('smarter-one-runs', deviceNoun(), givesGoodAnswers(smarter.id))}
              </p>
              <Button
                size="sm"
                variant="outline"
                className="w-full"
                data-action="model-smarter-open"
                onClick={() => {
                  track('step_up', {
                    moment: 'model_page',
                    action: 'open',
                    from_level: story.level
                  })
                  smarter.onOpen()
                }}
              >
                {`See ${smarter.name}`}
              </Button>
            </div>
          )}
          {bestHere && (
            <p className={lead}>{standingWords('best-here', deviceNoun(), givesGoodAnswers(id))}</p>
          )}
          <p>
            <span className={lead}>Good for: </span>
            {(readsPhotos ? words.goodForWithPhotos : words.goodFor).toLowerCase()}
          </p>
          <p>
            <span className={lead}>Double-check: </span>
            {words.checkOn.toLowerCase()}
          </p>
        </>
      )}
      {story.kind === 'changed' && words && (
        <>
          <h3 className="text-base text-white">{`Based on ${story.original}`}</h3>
          <p>Someone changed it, so it may answer differently from the original.</p>
          <p>
            <span className={lead}>The original: </span>
            {words.name.toLowerCase()}. {words.expect}
          </p>
        </>
      )}
      {story.kind === 'unknown' && (
        <>
          <h3 className="text-base text-white">We haven’t tried this one</h3>
          <p>
            {[sizeExpectation(paramsBillion), readsPhotos ? 'It can read photos.' : undefined]
              .filter(Boolean)
              .join(' ') || 'Try it with something small first.'}
          </p>
        </>
      )}
      {description && <p className="text-neutral-500">{description}</p>}
    </section>
  )
}
