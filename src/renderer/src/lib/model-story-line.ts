import { HELPER_WORDS, type ModelStory } from '@offgrid/models'

/** The one line a model's card says about it: what it is good at, or what it was made from. */
export function storyLine(story: ModelStory, readsPhotos: boolean): string | undefined {
  if (story.kind === 'unknown') return undefined
  if (story.kind === 'changed') return `Based on ${story.original}`
  const words = HELPER_WORDS[story.level]
  return readsPhotos ? words.goodForWithPhotos : words.goodFor
}
