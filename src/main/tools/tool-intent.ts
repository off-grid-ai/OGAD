// Which tools a request is FOR, decided by MiniLM against example requests.
//
// A one-line tool description is a poor target for a small embedding model: "draw a dog" scored
// 0.20 against generate_image's description (under the 0.24 floor), while "Create a 3D starfield in
// a single HTML file… Render hundreds of stars" scored the same. Example requests separate them:
// each tool below lists requests it serves, and ANSWER_IN_CHAT lists requests the model answers in
// the chat itself (code, HTML pages, prose, questions, greetings). A tool is offered when the
// request sits closer to its examples than to the chat answers. Extend the examples to teach it;
// do not add word rules. MiniLM hears the topic first and the act second, so teach a topic on both
// sides: with "add these groceries to my cart" here and no grocery list among the chat answers,
// "make a shopping list" went to the browser, and so did one in three everyday questions. Until the embedding model is on the computer, the same examples are compared by
// the words they share (toolIntentsByWords), so a plain question is never handed to a tool that acts.

import { terms } from './tool-ranking'

/** Code and pages the model writes itself, in the chat. A long request is also matched against
 *  these sentence by sentence: "Make an interactive fireworks show in one small HTML file… Dark
 *  night sky. Use vanilla JavaScript and canvas" averages out to a picture as a whole, but its
 *  last sentence is plainly code. */
export const BUILD_IN_CHAT = [
  'write an HTML file with a canvas animation',
  'build a three.js scene in a single HTML page',
  'create a small javascript game in one file',
  'build a snake game',
  'make a landing page in html and css',
  'make an interactive web page with vanilla js',
  'create a dashboard with charts in react',
  'write a webgl shader that looks like water',
  'build a todo app with local storage',
  'make a portfolio site with a dark theme',
  'create a 2d platformer I can play in the browser',
  'write a css animation for a button hover',
  'build a weather widget component',
  'write a python script that renames files',
  'write a bash script to back up my folder',
  'write a sql query for the top customers',
  'write a react component for a todo list',
  'write an SVG of a star in code',
  'fix this bug in my code',
  'build an audio visualiser with the web audio api',
  'make a drawing app with a canvas and brush sizes',
  'write a function that resizes images',
  'refactor this function to be faster'
]

/** Requests the model answers in the chat, with no tool. */
export const ANSWER_IN_CHAT = [
  ...BUILD_IN_CHAT,
  // Writing, questions and conversation
  'write an essay about climate change',
  'write a poem about the sea',
  'write a story of 500 words',
  'write a 1500 word story',
  'write a long story about an animal',
  'write a short story for my class',
  'tell me a bedtime story',
  'continue the story',
  'write the next chapter',
  'write three sentences about the history of tea',
  'write a product description for my shop',
  'give me five names for my dog',
  'explain how mountains form',
  'draft an email to my landlord',
  'write a cover letter for a design job',
  'explain how transformers work',
  'explain this stack trace',
  'why does my app crash on startup',
  'what should I have for dinner',
  'recommend a good book',
  'what is the capital of france',
  'how do i make sourdough bread',
  'compare these two laptops for me',
  'give me ideas for a birthday party',
  // Lists, plans, short texts and advice on the topics the acting tools' examples name
  'make a list of what to buy for dinner',
  'write a grocery list for the weekend',
  'what ingredients go into a curry',
  'give me a recipe for soup',
  'plan what to eat this month',
  'write a packing list for a holiday',
  'make a checklist for a house move',
  'write a to-do list for today',
  'turn my notes into a list',
  'make a list of books to read',
  'make a timetable for the week',
  'write a schedule for a conference',
  'plan a weekend in barcelona',
  'suggest things to do in london',
  'make a training plan for a marathon',
  'write a business plan for a bakery',
  'write a seating chart for a party',
  'make a table of countries and capitals',
  'write a menu for a restaurant',
  'write the text for an invitation',
  'write a short note to a colleague',
  'write a thank you message',
  'write a card for my grandmother',
  'write a caption for a photo',
  'write a social media post about our news',
  'write a tweet about the weather',
  'draft a reply to a customer',
  'write a letter to close my account',
  'write a complaint to the airline',
  'write a summary of this meeting',
  'how do i book a holiday',
  'how do i buy a house',
  'how do i open an account at a bank',
  'how do i cancel a contract',
  'how do i send a parcel abroad',
  'how does online banking work',
  'how much does a hotel usually cost',
  'what is a fair price for a used car',
  'what does a passport cost',
  'when is the best time to book flights',
  'tips for renting a flat',
  'tips for shopping on a budget',
  'what should i check before i buy a phone',
  'which laptop is best for work',
  'compare trains and planes for travel',
  'what should i pack for a trip',
  'what do i need for a barbecue',
  'questions to ask a new landlord',
  'how do i speed up my computer',
  'how do i change my wallpaper',
  'write instructions for using a printer',
  'describe a beach in one paragraph',
  // Reading what is attached, and requests that rule the web out
  'extract the text from the attached image',
  'read the handwriting in this photo',
  'transcribe the text in this picture',
  'what does this screenshot say',
  'do not use the web',
  'do not attempt to access the internet',
  'answer without searching online',
  'hi',
  'hello, how are you',
  'thanks, that helps',
  'tell me a joke',
  'summarise this article',
  'translate this into spanish'
]

/** Requests each routed tool serves. Tools not listed here route by their description. */
export const TOOL_INTENT_EXAMPLES: Readonly<Record<string, readonly string[]>> = {
  // By its description alone "write a python script" and, without MiniLM, every "write a story" went here. A small model
  // offered a tool it has no use for refuses the story.
  write_file: [
    'save this as a text file on my desktop',
    'save this story to my documents',
    'write a story and save it as a file on my desktop',
    'write a script and save it to my scripts folder',
    'save that to a file',
    'write this to notes.txt',
    'create a file called plan.md in my documents folder',
    // For "create a new file". Just that word: by words alone "create a new ..." would bring every poem and logo here.
    'a file',
    'put the summary in a file in my downloads',
    'add milk to shopping.md',
    'append this line to my log file',
    'edit the config file in this folder',
    'change the title in index.html',
    'replace the word draft with final in report.txt',
    'update the readme in my project folder',
    'export this table as a csv file'
  ],
  generate_image: [
    'draw a dog',
    'paint a sunset over the ocean',
    'make a picture of a cat in space',
    'design a logo for my coffee shop',
    'design an app icon with a cloud',
    'make an icon for my productivity app',
    'a flat vector illustration of a rocket',
    'create a poster for a jazz night',
    'generate a photo of a mountain cabin',
    'sketch a portrait of an old man',
    'an illustration of a dragon',
    'create a wallpaper with neon mountains',
    'show me an image of a red sports car',
    'a cartoon of my cat wearing sunglasses',
    'make a greeting card picture with balloons',
    'a watercolour of a forest in autumn',
    'a photorealistic shot of a bowl of ramen',
    'make an anime style character with blue hair',
    'create album cover art for a synthwave record',
    'a pixel art sprite of a knight',
    'render a 3d image of a futuristic car',
    'make a thumbnail image for my youtube video',
    'turn this into a picture: a castle on a cliff at night',
    'make a meme image of a surprised cat',
    'create 3 images of a beach at sunset',
    'draw illustrations for my story',
    'make a book cover for my novel',
    'illustrate this story',
    'draw a plate of food',
    'draw a cake with candles',
    'design a logo for a bakery',
    'design a flyer for a summer sale',
    'make a banner for a shop',
    'make an icon of a house',
    'paint a garden in the style of van gogh',
    'paint a portrait of my dog',
    'create an image of a person reading',
    'make pictures for each chapter of my book'
  ],
  read_url: [
    'read https://example.com/post and summarise it',
    'what does this article say https://news.example.com/story',
    'summarise this link',
    'open this url and tell me the main points',
    'fetch the page at example.org/pricing',
    'fetch the text of https://example.org',
    'open this link and tell me what it says',
    'read the supplied web addresses and compare them'
  ],
  web_use: [
    'book a table on opentable for tonight',
    'order this on amazon',
    'buy the cheapest usb-c cable online',
    'add these groceries to my cart on the supermarket site',
    'fill in the form on this website',
    'log in to my bank website and check the balance',
    'find flights to tokyo on google flights',
    'check in for my flight on the airline website',
    'track my parcel on the courier website',
    'buy concert tickets on ticketmaster',
    'reserve a rental car on the hertz website',
    'pay my electricity bill on the provider website',
    'subscribe to the mailing list on their site',
    'cancel my subscription on the account page of the website',
    'post this on linkedin',
    'reply to the latest comment on my instagram post',
    'can you check this site for me',
    'look at example.com and tell me what they sell',
    'go to the website and sign me up',
    'visit stripe.com and look up their pricing',
    'what does their website say about opening hours',
    'go to the store page and find the price of this laptop',
    'read the latest posts on hacker news',
    'browse the top threads on a subreddit',
    'summarise the front page of bbc news',
    'search youtube for a lofi playlist and play it',
    'find a hotel in paris on booking.com for next weekend',
    'order food from a delivery site',
    "order a cake from a shop's website",
    "put this in my basket on the store's website",
    'add batteries to my cart on walmart',
    'book a hotel room on hotels.com',
    "book a flight on the airline's website",
    'find the cheapest train on the rail website',
    'look for a flat on a rental site',
    'search ebay for a second hand bike',
    "check the price on the shop's site",
    'write a post on my facebook page',
    'tweet this from my account',
    'send a message to the seller on the marketplace site',
    'change my address in my online account',
    'download my invoice from my account on the website',
    'apply for the job on their website',
    "renew my insurance on the provider's site",
    "return my order on the shop's website",
    "book an appointment on the clinic's website",
    'read the headlines on a news website'
  ],
  computer_use: [
    'open spotify and play my liked songs',
    'change my wallpaper in system settings',
    'clean up my downloads folder',
    'turn on dark mode on my mac',
    'open the pdf in preview and export it',
    'click the send button in slack',
    'share the deck in whatsapp',
    'move these files into a new folder in finder',
    'open notes and write down this list',
    'open the calendar app and add my dentist appointment',
    'open notion and add a new page',
    'send this message in the discord app',
    'resize this image in the photos app',
    'open excel and sort the sheet by date',
    'turn the volume down and mute notifications',
    'empty the bin and free up disk space',
    'rename the files in this folder by date',
    'quit all the open apps',
    'connect to my airpods in bluetooth settings',
    'open word and write a letter',
    'open the calculator app',
    'open the terminal and run a command',
    'click the blue button in the window',
    'click ok in the dialog',
    'press play in the video player',
    'drag the file into the folder',
    'copy the photos into another folder',
    'delete the old files in my downloads folder',
    'close the browser window',
    'turn off the wifi',
    'make the screen brighter',
    'use computer use to press the button in the window called settings'
  ]
}

/** A routed tool must reach this similarity to its closest example… */
export const TOOL_INTENT_FLOOR = 0.3
/** …and beat the closest chat answer by this much. */
export const TOOL_INTENT_MARGIN = 0.05
/** One sentence asks for a tool on its own when it is this close to the tool's examples (and beats
 *  its own chat answers): "draw a dog. write an HTML file…" is two tasks. A descriptive sentence
 *  inside a build request stays below it ("…a rocket that bursts into colourful sparks" 0.51). */
export const TOOL_INTENT_SENTENCE_FLOOR = 0.6

export type Embed = (text: string) => Promise<number[]>

function dot(a: number[], b: number[]): number {
  let s = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) s += (a[i] ?? 0) * (b[i] ?? 0)
  return s
}

type ExampleVectors = Map<string, Promise<number[]>>
const exampleVecCache: ExampleVectors = new Map()

function embedExample(text: string, embed: Embed, cache: ExampleVectors): Promise<number[]> {
  let hit = cache.get(text)
  if (!hit) {
    hit = embed(text)
    hit.catch(() => cache.delete(text))
    cache.set(text, hit)
  }
  return hit
}

async function closest(
  query: number[],
  examples: readonly string[],
  embed: Embed,
  cache: ExampleVectors
): Promise<number> {
  const vecs = await Promise.all(examples.map((e) => embedExample(e, embed, cache)))
  return Math.max(-1, ...vecs.map((v) => dot(query, v)))
}

/** How close a request is to what the model answers in the chat itself, from 0 to 1. */
export const chatCloseness = (query: number[], embed: Embed): Promise<number> =>
  closest(query, ANSWER_IN_CHAT, embed, exampleVecCache)

/** Embed every example not yet cached in one call, so the first message does not wait for them one
 *  by one. A failure leaves them to embedExample. */
export async function cacheToolExamples(
  names: readonly string[],
  embedMany: (texts: string[]) => Promise<number[][]>,
  cache: ExampleVectors = exampleVecCache
): Promise<void> {
  const examples = [...ANSWER_IN_CHAT, ...names.flatMap((name) => toolIntentExamples(name) ?? [])]
  const missing = [...new Set(examples)].filter((text) => !cache.has(text))
  if (!missing.length) return
  try {
    const vectors = await embedMany(missing)
    missing.forEach((text, i) => {
      const vector = vectors[i]
      if (vector?.length) cache.set(text, Promise.resolve(vector))
    })
  } catch {
    /* embedExample asks for each on its own */
  }
}

/** Example requests for tools a Pro feature adds while it is active. Core never names them. */
const extensionExamples = new Map<string, readonly string[]>()
export function registerToolIntentExamples(name: string, examples: readonly string[]): () => void {
  extensionExamples.set(name, examples)
  return () => {
    if (extensionExamples.get(name) === examples) extensionExamples.delete(name)
  }
}

/** A routed tool's example requests: core's own, or ones a Pro feature registered. */
export function toolIntentExamples(name: string): readonly string[] | undefined {
  return TOOL_INTENT_EXAMPLES[name] ?? extensionExamples.get(name)
}

/** The routed tools (by name) this request is for, with their scores. `query` is the request's
 *  embedding; `sentences` are the embeddings of its sentences: each is matched against the code
 *  examples, and each can ask for a tool on its own. Tools without examples are not judged here. */
export async function toolIntents(
  query: number[],
  embed: Embed,
  names: readonly string[] = [...Object.keys(TOOL_INTENT_EXAMPLES), ...extensionExamples.keys()],
  sentences: readonly number[][] = [],
  cache: ExampleVectors = exampleVecCache
): Promise<Map<string, number>> {
  let chat = await closest(query, ANSWER_IN_CHAT, embed, cache)
  for (const sentence of sentences)
    chat = Math.max(chat, await closest(sentence, BUILD_IN_CHAT, embed, cache))
  const picked = new Map<string, number>()
  for (const name of names) {
    const examples = toolIntentExamples(name)
    if (!examples) continue
    const score = await closest(query, examples, embed, cache)
    if (score >= TOOL_INTENT_FLOOR && score > chat + TOOL_INTENT_MARGIN) picked.set(name, score)
    // A code sentence must not veto a separate, confident task in another sentence.
    for (const sentence of sentences) {
      const own = await closest(sentence, examples, embed, cache)
      if (own < TOOL_INTENT_SENTENCE_FLOOR) continue
      if (own > (await closest(sentence, ANSWER_IN_CHAT, embed, cache)) + TOOL_INTENT_MARGIN)
        picked.set(name, Math.max(picked.get(name) ?? 0, own))
    }
  }
  return picked
}

/** The request's sentences, for toolIntents. A one-sentence request has none beyond itself. */
export function requestSentences(request: string): string[] {
  const sentences = request
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 3)
  return sentences.length > 1 ? sentences.slice(0, 12) : []
}

const wordIndex = new Map<string, number>()
const wordVecCache: ExampleVectors = new Map()

/** A text as the words in it, normalized like an embedding, so two texts compare by shared words. */
async function embedWords(text: string): Promise<number[]> {
  const words = [...new Set(terms(text))]
  const vector: number[] = []
  for (const word of words) {
    if (!wordIndex.has(word)) wordIndex.set(word, wordIndex.size)
    vector[wordIndex.get(word) ?? 0] = 1 / Math.sqrt(words.length)
  }
  return vector
}

/** toolIntents for when no embedding model can judge: still downloading, or offline without it. */
export async function toolIntentsByWords(
  request: string,
  names?: readonly string[]
): Promise<Map<string, number>> {
  const sentences = await Promise.all(requestSentences(request).map(embedWords))
  return toolIntents(await embedWords(request), embedWords, names, sentences, wordVecCache)
}

/** Test-only: forget cached example embeddings. */
export function _clearToolIntentCache(): void {
  exampleVecCache.clear()
}
