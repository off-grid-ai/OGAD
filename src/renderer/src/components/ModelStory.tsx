import React, { useEffect, useMemo, useState } from 'react'
import {
  findModelStory,
  HELPER_WORDS,
  modelStory,
  sizeExpectation,
  type ModelStory as Story
} from '@offgrid/models'

/** The one line a model's card says about it: what it is good at, or what it was made from. */
export function storyLine(story: Story, readsPhotos: boolean): string | undefined {
  if (story.kind === 'unknown') return undefined
  if (story.kind === 'changed') return `Based on ${story.original}`
  const words = HELPER_WORDS[story.level]
  return readsPhotos ? words.goodForWithPhotos : words.goodFor
}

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
 * What a chat model is like, before anyone downloads it: how much it helps, beside ChatGPT, what it is good for and
 * what to check. The phone app says the same words. A model we have not tried gets facts and no promises.
 */
export function ModelStory({
  id,
  madeFrom,
  readsPhotos,
  paramsBillion,
  description
}: {
  id: string
  madeFrom?: string
  readsPhotos: boolean
  paramsBillion?: number
  /** What its maker or our catalog says about it. */
  description?: string
}): React.JSX.Element {
  const story = useModelStory(id, madeFrom)
  const words = story.kind === 'unknown' ? undefined : HELPER_WORDS[story.level]
  const lead = 'text-neutral-100'
  return (
    <section aria-label="What it's like" className="space-y-2 text-xs leading-relaxed text-neutral-300">
      {story.kind === 'known' && words && (
        <>
          <h3 className="text-base text-white">{words.name}</h3>
          <p>{words.versus}</p>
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
            {words.name.toLowerCase()}. {words.versus}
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
