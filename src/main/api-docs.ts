// Self-hosted API documentation for the local model gateway.
//
//   GET /openapi.json -> OpenAPI 3.1 spec describing every endpoint
//   GET /docs         -> Scalar API Reference (interactive playground: try requests,
//                        copy as cURL/Python/JS, browse schemas) rendered from the spec.
//                        curl/SDKs (Accept: */*) get a plain-text quick reference instead.
//
// Scalar loads from a CDN at view time (the docs page only, never the API path): one pinned version, checked by
// its hash. The page itself may connect only to this gateway, and Scalar's own online extras are off.
// The playground calls the live gateway directly — CORS is open on the server.

import { GATEWAY_HOST } from '../shared/ports'

export function docsText(port: number): string {
  const b = `http://${GATEWAY_HOST}:${port}`
  return `Off Grid AI — Local Model Gateway
OpenAI-compatible. Base URL: ${b}/v1  (API keys: Gateway > API keys)

TEXT -> TEXT          POST ${b}/v1/chat/completions   {model, messages, stream?}
IMAGE -> TEXT         POST ${b}/v1/chat/completions   (image_url part: data URL or http(s) URL)
EMBEDDINGS            POST ${b}/v1/embeddings          {input}  (local all-MiniLM-L6-v2, 384-dim)
SPEECH -> TEXT (STT)  POST ${b}/v1/audio/transcriptions  multipart: file
TEXT -> SPEECH (TTS)  POST ${b}/v1/audio/speech        {input, voice?}  -> audio/wav
  voices              GET  ${b}/v1/audio/voices
TEXT -> VIDEO (Pro)   POST ${b}/v1/videos             OpenAI video API: {model?, prompt, seconds?, size?, input_reference?} (+ Off Grid: negative_prompt, steps, guidance, seed, fps, frames, consent, client_job_id) -> Video object
  models + limits     GET ${b}/v1/videos/models
  status              GET ${b}/v1/videos/:id       (completed: ran_on = {runtime, device, fallback_from = [{runtime, device, reason}]} for each engine step that failed first)
  download            GET ${b}/v1/videos/:id/content -> video/mp4 (?variant=thumbnail -> image/png)
  stop                DELETE ${b}/v1/videos/:id
STORY -> FILM (Pro)   POST ${b}/v1/stories            {story, characters?, photos?, init_images?, quality?, schedule?} -> 202 job
  status              GET ${b}/v1/stories/:id      (done: content_url, model, fallback_from = [{model, reason}] when another model made it, ran_on as for videos)
  download            GET ${b}/v1/stories/:id/content -> video/mp4 (captions: /captions -> text/vtt)
  stop                POST ${b}/v1/stories/:id/cancel
  Without Pro both answer 402 pro_required; an unsafe request answers 422 safety_refused.
SEARCH (Pro)          POST ${b}/v1/search             {query, limit?, sources?} -> {data:[{id, title, snippet, kind, source, timestamp, deepLinkId}]}
TEXT -> IMAGE         POST ${b}/v1/images              {prompt, aspect_ratio?, resolution?, seed?}
IMAGE -> IMAGE        POST ${b}/v1/images              {prompt, input_references:[{image_url:{url}}]}
  (OpenAI aliases)    POST ${b}/v1/images/generations  |  POST ${b}/v1/images/edits (multipart)
GATEWAY STATUS        GET  ${b}/v1/gateway/status       mode, slots; per runtime running, waiting, refused

Open ${b}/docs in a browser for the interactive playground. Repo: docs/API.md.
`
}

/** The docs page's script. The hash is the one jsDelivr publishes for this file: change both together. */
const SCALAR = {
  src: 'https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.89.0/dist/browser/standalone.js',
  integrity: 'sha256-Ai3OecS0N3GsPMHi4ljGxiZ+q2g6qgA2npo1iqe6Hs0='
}

/** Interactive docs shell (Scalar API Reference) pointed at /openapi.json. */
export function docsHtml(port: number): string {
  const b = `http://${GATEWAY_HOST}:${port}`
  const policy = [
    "default-src 'none'",
    `script-src ${SCALAR.src}`,
    "style-src 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    `connect-src 'self' ${b}`,
    "base-uri 'none'",
    "form-action 'none'"
  ].join('; ')
  return `<!doctype html>
<html lang="en"><head>
  <meta charset="utf-8"/>
  <meta http-equiv="Content-Security-Policy" content="${policy}"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>Off Grid AI — Local API</title>
  <style>
    body{ margin:0; background:#0A0A0A; }
    /* Brand the Scalar theme: Menlo mono + emerald accent + near-black base. */
    :root{
      --scalar-font:'Menlo','SF Mono',monospace;
      --scalar-font-code:'Menlo','SF Mono',monospace;
      --scalar-color-accent:#34D399;
    }
    .dark-mode{
      --scalar-background-1:#0A0A0A; --scalar-background-2:#111; --scalar-background-3:#1a1a1a;
      --scalar-border-color:#222; --scalar-color-accent:#34D399; --scalar-color-1:#e8e8e8; --scalar-color-2:#aaa;
      --scalar-button-1:#34D399; --scalar-button-1-color:#0A0A0A;
    }
  </style>
</head><body>
  <script id="api-reference" data-url="${b}/openapi.json"
          data-configuration='{"theme":"none","agent":{"disabled":true},"telemetry":false,"showDeveloperTools":"never","darkMode":true,"hideDownloadButton":false,"defaultHttpClient":{"targetKey":"shell","clientKey":"curl"},"hiddenClients":["c","clojure","csharp","go","http","java","kotlin","objc","ocaml","php","powershell","r","ruby","swift","httpie","wget","undici","axios","ofetch","unirest","nsurlsession","asynchttp","nethttp","okhttp","restsharp","native","cohttp","webrequest","jquery","xhr"]}'></script>
  <script src="${SCALAR.src}" integrity="${SCALAR.integrity}" crossorigin="anonymous"></script>
</body></html>`
}

/** OpenAPI 3.1 spec. `modalities`/`imageModels` come from live gateway state. */
export function openApiSpec(
  port: number,
  modalities: Record<string, string>,
  imageModels: string[]
): unknown {
  const ready = (k: string): string => (modalities[k] === 'ready' ? 'ready' : 'not installed')
  const imgEnum = imageModels.length ? { enum: imageModels } : {}

  // Opt-in async: any POST accepts ?async=true (or body async:true / X-Async header)
  // and returns 202 with a request resource you poll via GET /v1/requests/{id}.
  const asyncParam = {
    name: 'async',
    in: 'query',
    required: false,
    schema: { type: 'boolean', default: false },
    description:
      'Run asynchronously: returns 202 + a request_id and poll_url instead of waiting for the result.'
  }

  const videoCreateSchema = {
    type: 'object',
    required: ['prompt'],
    properties: {
      model: { type: 'string', description: 'An id from GET /v1/videos/models. Default: the active model.' },
      prompt: { type: 'string' },
      seconds: { type: 'string', description: 'Whole seconds, e.g. "4".' },
      size: { type: 'string', description: 'WIDTHxHEIGHT, e.g. "832x480". Multiples of 16 (32 for LTX), up to 1280x720.' },
      input_reference: {
        type: 'object',
        properties: { image_url: { type: 'string' } },
        description: 'Start image: a PNG or JPEG data URL or http(s) URL (≤ 8 MB). Needs a model whose supported_frame_images lists first_frame.'
      },
      negative_prompt: { type: 'string' },
      steps: { type: 'integer', minimum: 4, maximum: 50 },
      guidance: { type: 'number', minimum: 0, maximum: 20 },
      seed: { type: 'integer', minimum: -1, maximum: 2147483647 },
      fps: { type: 'integer', minimum: 4, maximum: 24 },
      frames: { type: 'integer', minimum: 9, maximum: 121, description: '4n + 1 for Wan and Hunyuan; 8n + 1 for LTX.' },
      enhance_prompt: { type: 'boolean' },
      init_image_source: { type: 'string', enum: ['photo', 'generated'], description: 'generated: a frame of a clip Off Grid made, which needs no consent.' },
      ref_images: { type: 'array', maxItems: 4, items: { type: 'string' }, description: 'Photos of a person to keep, as data URLs. Send consent: true.' },
      consent: { type: 'boolean', description: 'The photos show the sender or people who agreed.' },
      client_job_id: { type: 'string', minLength: 16, maxLength: 100 },
      format: { type: 'string', enum: ['portrait', 'landscape', 'square'] },
      use_remote: { type: 'boolean', default: false, description: 'Use the active OpenRouter video model. Stop ends local polling; OpenRouter may continue and charge for it.' }
    }
  }

  const videoObjectSchema = {
    type: 'object',
    properties: {
      id: { type: 'string' },
      object: { type: 'string', enum: ['video'] },
      status: { type: 'string', enum: ['queued', 'in_progress', 'completed', 'failed'] },
      progress: { type: 'integer', minimum: 0, maximum: 100 },
      created_at: { type: 'integer' },
      completed_at: { type: 'integer', nullable: true },
      expires_at: { type: 'integer', nullable: true },
      model: { type: 'string' },
      prompt: { type: 'string' },
      seconds: { type: 'string' },
      size: { type: 'string' },
      remixed_from_video_id: { type: 'string', nullable: true },
      error: { type: 'object', nullable: true, properties: { code: { type: 'string' }, message: { type: 'string' } } },
      stage: { type: 'string', nullable: true },
      step_progress: { type: 'object', nullable: true },
      preview: { type: 'object', nullable: true },
      result: { type: 'object', nullable: true }
    }
  }

  const errorResponse = {
    description: 'Error',
    content: {
      'application/json': {
        schema: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: { message: { type: 'string' }, type: { type: 'string' } }
            }
          }
        }
      }
    }
  }

  const imageResultSchema = {
    type: 'object',
    properties: {
      created: { type: 'integer' },
      data: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            b64_json: { type: 'string', description: 'Base64-encoded PNG' },
            seed: { type: 'integer' },
            model: { type: 'string' }
          }
        }
      },
      usage: { type: 'object' }
    }
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Off Grid AI — Local Model Gateway',
      version: '1.0.0',
      description: `One **OpenAI-compatible** API for every on-device modality. API keys can be required in Gateway > API keys.

**Live status:** text: ${ready('text')} · vision: ${ready('vision_understanding')} · embeddings: ${ready('embeddings')} · STT: ${ready('transcription')} · TTS: ${ready('speech')} · image gen: ${ready('image_generation')} · MCP: ready

## Authentication

Create named keys in **Gateway > API keys**. Each key can expire or be revoked independently. Creating the first key requires authentication. Send \`Authorization: Bearer <key>\` on every model request, including list, poll, and cancel calls. Missing, expired, or revoked keys return 401. Locked key storage returns 503. Revoking all keys does not turn authentication off. Health, docs, MCP, and the paired extension retain their existing access rules. API keys do not grant MCP action access.

## SDKs

The gateway speaks the OpenAI wire format, so the **universal SDK is the OpenAI SDK** — just point \`base_url\` here and leave the key blank. No Off Grid AI–specific SDK is required.

\`\`\`python
from openai import OpenAI
client = OpenAI(base_url="${b(port)}/v1", api_key="YOUR_API_KEY")
client.chat.completions.create(model="local", messages=[{"role":"user","content":"hi"}])
\`\`\`

\`\`\`javascript
import OpenAI from "openai";
const client = new OpenAI({ baseURL: "${b(port)}/v1", apiKey: "YOUR_API_KEY" });
\`\`\`

| Surface | SDK | Status |
|---|---|---|
| REST — chat, embeddings, audio, images | OpenAI SDK (Python / JS / Go / Rust / …) | ✅ works today |
| MCP tools | any MCP client · \`@modelcontextprotocol/sdk\` | ✅ works today |
| Off Grid AI native SDK (thin convenience wrapper) | \`@offgrid/sdk\` | 🚧 coming soon |

## MCP server

Off Grid AI is **also an MCP server** (Streamable HTTP, stateless) at \`POST ${b(port)}/mcp\`. Any MCP client can run the on-device models as tools — the inference layer for the whole device.

**Tools:** \`generate_text\`, \`describe_image\`, \`generate_image\`, \`edit_image\`, \`transcribe_audio\`, \`text_to_speech\`, \`embed\`.
With Pro and a video model, MCP also lists \`generate_video\` and \`video_generation_status\`. In the app's chat, Pro adds \`generate_video\` (\`prompt\`, optional \`start_image: "last_image"\` to animate the chat's last image) and \`make_film\` (\`sentence\`: starts a draft film in Video Studio).

List the tools:

\`\`\`bash
curl ${b(port)}/mcp \\
  -H 'Content-Type: application/json' \\
  -H 'Accept: application/json, text/event-stream' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
\`\`\`

Call one:

\`\`\`bash
curl ${b(port)}/mcp -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \\
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"generate_text","arguments":{"prompt":"Write a haiku."}}}'
\`\`\`

Register it with an MCP client (HTTP transport):

\`\`\`json
{ "mcpServers": { "off-grid": { "url": "${b(port)}/mcp" } } }
\`\`\`

## Models

On-device models behind the API (all local; none are cloud-hosted):

| Role | Model | Endpoint |
|---|---|---|
| Text + vision | local VLM — see \`GET /v1/models\` | \`/v1/chat/completions\` |
| Embeddings | all-MiniLM-L6-v2 (384-dim) | \`/v1/embeddings\` |
| Speech → text | whisper.cpp | \`/v1/audio/transcriptions\` |
| Text → speech | Kokoro-82M | \`/v1/audio/speech\` |
| Image (gen + edit) | ${imageModels.length ? imageModels.join(', ') : '_install one from the Models screen_'} | \`/v1/images\` |

## Async & polling

Every response carries an \`X-Request-Id\`. Any POST can run async — \`?async=true\`, body \`"async": true\`, or header \`X-Async: true\` → \`202\` with a \`request_id\` and \`poll_url\`. Poll RESTfully with \`GET /v1/requests/{request_id}\` (canonical) or the per-collection resource (e.g. \`GET /v1/images/{id}\`). There is no \`/poll\` verb — you read the resource.

A chat that names a model this computer cannot serve is answered by its active chat model, and says so: the response carries \`X-Offgrid-Fallback-Model\` with the model that answered. A stream sends it as an \`offgrid_status\` frame with \`phase: "fallback"\`, \`requested\` and \`model\`.

Cancel an image request with \`DELETE /v1/requests/{request_id}\`. The response carries \`request_id\`, \`status\`, and \`cancelled\`. A stopped request polls as \`failed\` with \`error.type: cancelled\`. Repeating cancellation is safe. Completed work stays completed; unknown IDs return 404; other modalities return 409. Closing an async response does not cancel its work.

## Performance & memory

Models swap in/out (Apple Silicon unified memory): image generation pauses the LLM, TTS runs in a killable subprocess, STT is one-shot. HTTP timeouts are disabled so long diffusion runs and first-run downloads complete — use a client timeout ≥120s for images/TTS (or just use async + polling). While the LLM reloads after image gen, chat may briefly return \`502\` — retry after a moment.`
    },
    servers: [{ url: b(port), description: 'Local gateway (loopback)' }],
    tags: [
      { name: 'Chat', description: 'Text → text and image → text (vision)' },
      { name: 'Embeddings' },
      { name: 'Audio', description: 'Speech-to-text and text-to-speech' },
      { name: 'Images', description: 'Text-to-image and image-to-image' },
      { name: 'Requests', description: 'Poll async requests (request_id)' },
      { name: 'MCP', description: 'Model Context Protocol server — on-device models as MCP tools' }
    ],
    paths: {
      '/v1/chat/completions': {
        post: {
          tags: ['Chat'],
          summary: 'Chat completion (text & vision)',
          parameters: [asyncParam],
          description:
            'OpenAI chat completions. For vision, add an `image_url` content part — the `url` may be a base64 data URL or a remote http(s)/file URL (the gateway fetches & inlines remote images). Set `stream: true` for SSE.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['messages'],
                  properties: {
                    model: { type: 'string', default: 'local' },
                    messages: { type: 'array', items: { type: 'object' } },
                    stream: { type: 'boolean', default: false },
                    max_tokens: { type: 'integer' },
                    temperature: { type: 'number' },
                    response_format: { type: 'object' }
                  }
                },
                examples: {
                  text: {
                    summary: 'Text',
                    value: {
                      model: 'local',
                      messages: [{ role: 'user', content: 'Write a haiku about local AI.' }],
                      chat_template_kwargs: { enable_thinking: false }
                    }
                  },
                  vision: {
                    summary: 'Image → text (vision)',
                    value: {
                      model: 'local',
                      messages: [
                        {
                          role: 'user',
                          content: [
                            { type: 'text', text: 'What is in this image?' },
                            {
                              type: 'image_url',
                              image_url: { url: 'https://example.com/photo.jpg' }
                            }
                          ]
                        }
                      ]
                    }
                  }
                }
              }
            }
          },
          responses: {
            '200': { description: 'OpenAI chat.completion object' },
            default: errorResponse
          }
        }
      },
      '/v1/gateway/status': {
        get: {
          tags: ['Gateway'],
          summary: 'Mode, requests at once, and each runtime\'s running, waiting and refused (429) counts',
          responses: {
            '200': {
              description:
                'Team mode reads each runtime\'s line; single mode shows its one-at-a-time queue (null where none applies)',
              content: {
                'application/json': {
                  schema: { type: 'object' },
                  example: {
                    object: 'gateway.status',
                    mode: 'team',
                    requests_at_once: 'auto',
                    slots: 4,
                    runtimes: { chat: { capacity: 4, running: 2, waiting: 0, refused: 0 } }
                  }
                }
              }
            },
            default: errorResponse
          }
        }
      },
      '/v1/embeddings': {
        post: {
          tags: ['Embeddings'],
          summary: 'Create embeddings (local all-MiniLM-L6-v2, 384-dim)',
          parameters: [asyncParam],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['input'],
                  properties: {
                    input: {
                      oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }]
                    },
                    model: { type: 'string', default: 'all-MiniLM-L6-v2' }
                  }
                },
                example: { input: ['text one', 'text two'] }
              }
            }
          },
          responses: {
            '200': {
              description: 'OpenAI list of embeddings',
              content: { 'application/json': { schema: { type: 'object' } } }
            },
            default: errorResponse
          }
        }
      },
      '/v1/audio/transcriptions': {
        post: {
          tags: ['Audio'],
          summary: 'Speech → text (whisper.cpp)',
          parameters: [asyncParam],
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  required: ['file'],
                  properties: {
                    file: {
                      type: 'string',
                      format: 'binary',
                      description: 'Audio file (wav/mp3/m4a…)'
                    },
                    response_format: { type: 'string', enum: ['json', 'text'], default: 'json' }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Transcript',
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { text: { type: 'string' } } }
                }
              }
            },
            default: errorResponse
          }
        }
      },
      '/v1/audio/speech': {
        post: {
          tags: ['Audio'],
          summary: 'Text → speech (Kokoro-82M) — returns audio/wav',
          parameters: [asyncParam],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['input'],
                  properties: {
                    input: { type: 'string', description: 'Text to speak (≤2000 chars)' },
                    voice: { type: 'string', default: 'af_heart' },
                    response_format: {
                      type: 'string',
                      enum: ['wav', 'json'],
                      default: 'wav',
                      description: 'wav → raw bytes; json → { audio: dataURL }'
                    }
                  }
                },
                example: { input: 'Hello from Off Grid AI.', voice: 'af_heart' }
              }
            }
          },
          responses: {
            '200': {
              description: 'WAV audio',
              content: { 'audio/wav': { schema: { type: 'string', format: 'binary' } } }
            },
            default: errorResponse
          }
        }
      },
      '/v1/audio/voices': {
        get: {
          tags: ['Audio'],
          summary: 'List TTS voices',
          responses: {
            '200': {
              description: 'Voice ids',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { voices: { type: 'array', items: { type: 'string' } } }
                  }
                }
              }
            }
          }
        }
      },
      '/v1/images': {
        post: {
          tags: ['Images'],
          summary: 'Text → image  &  image → image',
          parameters: [asyncParam],
          description:
            'Include `input_references` to do image-to-image. Returns base64 PNG. Image generation pauses the LLM while it runs (one at a time).',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['prompt'],
                  properties: {
                    prompt: { type: 'string' },
                    input_references: {
                      type: 'array',
                      description:
                        'Init image(s) for image-to-image. data URL, http(s), or file path.',
                      items: {
                        type: 'object',
                        properties: {
                          type: { type: 'string', example: 'image_url' },
                          image_url: { type: 'object', properties: { url: { type: 'string' } } }
                        }
                      }
                    },
                    strength: { type: 'number', description: 'img2img only, 0–1 (default ~0.75)' },
                    aspect_ratio: { type: 'string', example: '16:9' },
                    resolution: { type: 'string', enum: ['512', '1K', '2K'], default: '1K' },
                    size: { type: 'string', example: '1024x1024' },
                    width: { type: 'integer' },
                    height: { type: 'integer' },
                    steps: { type: 'integer' },
                    seed: { type: 'integer' },
                    cfg_scale: { type: 'number' },
                    negative_prompt: { type: 'string' },
                    model: { type: 'string', ...imgEnum },
                    allow_unsafe_memory_override: {
                      type: 'boolean',
                      description:
                        'Run a remote image request after confirming its memory-limit warning.'
                    },
                    response_format: {
                      type: 'string',
                      enum: ['b64_json', 'url'],
                      default: 'b64_json'
                    }
                  }
                },
                examples: {
                  txt2img: {
                    summary: 'Text → image',
                    value: {
                      prompt: 'a lighthouse at dusk, watercolor',
                      aspect_ratio: '16:9',
                      resolution: '1K'
                    }
                  },
                  img2img: {
                    summary: 'Image → image',
                    value: {
                      prompt: 'make it a snowy winter scene',
                      strength: 0.6,
                      input_references: [
                        { type: 'image_url', image_url: { url: 'data:image/png;base64,...' } }
                      ]
                    }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Generated image',
              content: { 'application/json': { schema: imageResultSchema } }
            },
            '501': errorResponse,
            default: errorResponse
          }
        }
      },
      '/v1/videos': {
        post: {
          tags: ['Videos'],
          summary: 'Generate a video (OpenAI video API)',
          description:
            "OpenAI's POST /v1/videos: answers with a Video object at once; poll GET /v1/videos/{id}. Off Grid fields are optional extras. seconds becomes the nearest valid frame count at the model's own frame rate, up to its longest clip; frames wins over seconds. Reuse client_job_id with the same body to recover a lost response without generating another clip.",
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: videoCreateSchema },
              'multipart/form-data': {
                schema: {
                  ...videoCreateSchema,
                  properties: {
                    ...videoCreateSchema.properties,
                    input_reference: { type: 'string', format: 'binary', description: 'Start image, PNG or JPEG.' }
                  }
                }
              }
            }
          },
          responses: {
            '200': { description: 'The Video object', content: { 'application/json': { schema: videoObjectSchema } } },
            '402': { description: 'Video needs Off Grid AI Pro (error type pro_required)' },
            '422': { description: 'The request was refused by the safety check (safety_refused)' },
            default: errorResponse
          }
        }
      },
      '/v1/videos/models': {
        get: {
          tags: ['Videos'],
          summary: 'Installed video models and their limits',
          description:
            "OpenRouter's fields (supported_durations, supported_sizes, supported_aspect_ratios, supported_frame_images), plus limits: the exact grid each model renders on.",
          responses: { '200': { description: '{object: "list", data: [...]}' }, default: errorResponse }
        }
      },
      '/v1/search': {
        post: {
          tags: ['Search'],
          summary: 'Search everything this computer has seen (Pro)',
          description:
            'The Search screen engine: keywords and meaning, best first. Paired apps only; a website origin is refused.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['query'],
                  properties: {
                    query: { type: 'string' },
                    limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
                    sources: { type: 'array', items: { type: 'string' } }
                  }
                }
              }
            }
          },
          responses: {
            '200': { description: 'Ranked results: id, title, snippet, kind, source, timestamp, deepLinkId' },
            '402': { description: 'Search needs Off Grid AI Pro (pro_required)' },
            default: errorResponse
          }
        }
      },
      '/v1/stories': {
        post: {
          tags: ['Videos'],
          summary: 'Render a narrated short film from a story (Pro)',
          description:
            'The story holds 1–8 shots. Character photos and start images travel as data URLs keyed by id. The film renders in the queue of this computer: draft first, or final now or tonight.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['story'],
                  properties: {
                    story: { type: 'object' },
                    characters: { type: 'array', items: { type: 'object' } },
                    photos: { type: 'object', additionalProperties: { type: 'string' } },
                    init_images: { type: 'object', additionalProperties: { type: 'string' } },
                    quality: { type: 'string', enum: ['draft', 'final'] },
                    schedule: { type: 'string', enum: ['now', 'tonight'] }
                  }
                }
              }
            }
          },
          responses: {
            '202': { description: 'Accepted: request_id, poll_url, estimate_seconds, ready_at' },
            '402': { description: 'Video needs Off Grid AI Pro (pro_required)' },
            '422': { description: 'Refused by the safety check (safety_refused)' },
            default: errorResponse
          }
        }
      },
      '/v1/stories/{id}': {
        get: {
          tags: ['Videos'],
          summary: 'Story status, per-shot progress and estimate',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': {
              description:
                'Story with status and progress; when done, the model that made the film and fallback_from ([{model, reason}]) if it was not the model in use, and ran_on: where the engine made the clips and each engine step that failed first'
            },
            default: errorResponse
          }
        }
      },
      '/v1/stories/{id}/content': {
        get: {
          tags: ['Videos'],
          summary: 'Download the finished film (MP4 with narration and captions)',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Film', content: { 'video/mp4': { schema: { type: 'string', format: 'binary' } } } },
            default: errorResponse
          }
        }
      },
      '/v1/stories/{id}/cancel': {
        post: {
          tags: ['Videos'],
          summary: 'Stop this film',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Stop requested' }, default: errorResponse }
        }
      },
      '/v1/videos/{id}': {
        get: {
          tags: ['Videos'],
          summary: 'The Video object: status, progress and result',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': {
              description:
                'status is queued, in_progress, completed or failed; progress is 0-100. A stopped job fails with error.code cancelled; a job a restart interrupted fails with error.code interrupted. Off Grid extras while running: stage, step_progress and preview (a decoded frame at content?variant=thumbnail). A completed job carries result: the clip metadata and its sync id.',
              content: { 'application/json': { schema: videoObjectSchema } }
            },
            default: errorResponse
          }
        },
        delete: {
          tags: ['Videos'],
          summary: 'Stop a running job, or forget a finished one',
          description: 'A stopped job stays readable and fails with error.code cancelled. The clip stays in the library.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: '{id, object: "video.deleted", deleted: true}' }, default: errorResponse }
        }
      },
      '/v1/videos/{id}/content': {
        get: {
          tags: ['Videos'],
          summary: 'Download the completed MP4, or the thumbnail',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'variant', in: 'query', schema: { type: 'string', enum: ['video', 'thumbnail'], default: 'video' } }
          ],
          responses: {
            '200': {
              description: 'video/mp4, or image/png for the thumbnail',
              content: {
                'video/mp4': { schema: { type: 'string', format: 'binary' } },
                'image/png': { schema: { type: 'string', format: 'binary' } }
              }
            },
            '404': { description: 'Not ready yet' },
            default: errorResponse
          }
        }
      },
      '/v1/images/generations': {
        post: {
          tags: ['Images'],
          summary: 'OpenAI alias — generations (text → image)',
          parameters: [asyncParam],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['prompt'],
                  properties: {
                    prompt: { type: 'string' },
                    size: { type: 'string' },
                    model: { type: 'string', ...imgEnum }
                  }
                },
                example: { prompt: 'a yellow rubber duck', size: '512x512' }
              }
            }
          },
          responses: {
            '200': {
              description: 'Generated image',
              content: { 'application/json': { schema: imageResultSchema } }
            },
            default: errorResponse
          }
        }
      },
      '/v1/images/edits': {
        post: {
          tags: ['Images'],
          summary: 'OpenAI alias — edits (image → image, multipart)',
          parameters: [asyncParam],
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  required: ['image', 'prompt'],
                  properties: {
                    image: { type: 'string', format: 'binary' },
                    prompt: { type: 'string' },
                    strength: { type: 'number' },
                    model: { type: 'string', ...imgEnum }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Edited image',
              content: { 'application/json': { schema: imageResultSchema } }
            },
            default: errorResponse
          }
        }
      },
      '/v1/requests/{request_id}': {
        delete: {
          tags: ['Requests'],
          summary: 'Cancel an image request',
          description:
            'Stops only the named queued or running image request. Repeated cancellation is safe. Polling reports failed with error.type cancelled. Completed requests stay completed.',
          parameters: [
            { name: 'request_id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: {
            '200': { description: 'Cancellation result with request_id, status and cancelled.' },
            '404': errorResponse,
            '409': errorResponse
          }
        },
        get: {
          tags: ['Requests'],
          summary: 'Poll a request (RESTful)',
          description:
            'Read the status/result of any async request. `status` is queued | running | completed | failed; when completed, `result` holds the modality payload; when failed, `error`.',
          parameters: [
            { name: 'request_id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: {
            '200': {
              description: 'Request resource',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      request_id: { type: 'string' },
                      kind: { type: 'string' },
                      status: {
                        type: 'string',
                        enum: ['queued', 'running', 'completed', 'failed']
                      },
                      result: { type: 'object' },
                      error: { type: 'object' }
                    }
                  }
                }
              }
            },
            '404': errorResponse
          }
        }
      },
      '/v1/requests': {
        get: {
          tags: ['Requests'],
          summary: 'List recent requests',
          responses: { '200': { description: 'List of requests' } }
        }
      },
      '/mcp': {
        post: {
          security: [],
          tags: ['MCP'],
          summary: 'MCP server (JSON-RPC over Streamable HTTP)',
          description:
            'Model Context Protocol endpoint (stateless). Send JSON-RPC: `initialize`, `tools/list`, `tools/call`. ' +
            'Tools: generate_text, describe_image, generate_image, edit_image, transcribe_audio, text_to_speech, embed. ' +
            'Requires `Accept: application/json, text/event-stream`. See the **MCP server** section above for client setup.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/McpRequest' },
                examples: {
                  list: {
                    summary: 'tools/list',
                    value: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }
                  },
                  call: {
                    summary: 'tools/call',
                    value: {
                      jsonrpc: '2.0',
                      id: 2,
                      method: 'tools/call',
                      params: { name: 'generate_text', arguments: { prompt: 'Write a haiku.' } }
                    }
                  }
                }
              }
            }
          },
          responses: { '200': { description: 'JSON-RPC result' }, default: errorResponse }
        }
      },
      '/health': {
        get: {
          tags: ['Chat'],
          summary: 'Gateway health & live modality status',
          security: [],
          responses: { '200': { description: 'OK' } }
        }
      }
    },
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Required when API key authentication is enabled in Gateway.'
        }
      },
      schemas: {
        Error: {
          type: 'object',
          description: 'OpenAI-style error envelope.',
          properties: {
            error: {
              type: 'object',
              properties: { message: { type: 'string' }, type: { type: 'string' } }
            }
          }
        },
        ChatMessage: {
          type: 'object',
          description:
            'A chat message. `content` is a string, or an array of parts (text + image_url) for vision.',
          properties: {
            role: { type: 'string', enum: ['system', 'user', 'assistant'] },
            content: {
              oneOf: [
                { type: 'string' },
                {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      type: { type: 'string', enum: ['text', 'image_url'] },
                      text: { type: 'string' },
                      image_url: {
                        type: 'object',
                        properties: {
                          url: { type: 'string', description: 'data: URL or http(s)/file URL' }
                        }
                      }
                    }
                  }
                }
              ]
            }
          },
          required: ['role', 'content']
        },
        ChatCompletionRequest: {
          type: 'object',
          required: ['messages'],
          properties: {
            model: { type: 'string', default: 'local' },
            messages: { type: 'array', items: { $ref: '#/components/schemas/ChatMessage' } },
            stream: { type: 'boolean', default: false },
            max_tokens: { type: 'integer' },
            temperature: { type: 'number' },
            response_format: {
              type: 'object',
              description: 'Grammar-constrained JSON / json_schema.'
            }
          }
        },
        EmbeddingRequest: {
          type: 'object',
          required: ['input'],
          properties: {
            input: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
            model: { type: 'string' }
          }
        },
        EmbeddingList: {
          type: 'object',
          properties: {
            object: { type: 'string', example: 'list' },
            data: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  object: { type: 'string' },
                  index: { type: 'integer' },
                  embedding: { type: 'array', items: { type: 'number' } }
                }
              }
            },
            model: { type: 'string', example: 'all-MiniLM-L6-v2' },
            usage: { type: 'object' }
          }
        },
        ImageRequest: {
          type: 'object',
          required: ['prompt'],
          properties: {
            prompt: { type: 'string' },
            input_references: {
              type: 'array',
              description:
                'Init image(s) for image-to-image. Each is { type: image_url, image_url: { url } }.',
              items: {
                type: 'object',
                properties: {
                  type: { type: 'string' },
                  image_url: { type: 'object', properties: { url: { type: 'string' } } }
                }
              }
            },
            strength: { type: 'number', description: 'img2img only, 0–1' },
            aspect_ratio: { type: 'string', example: '16:9' },
            resolution: { type: 'string', enum: ['512', '1K', '2K'] },
            size: { type: 'string', example: '1024x1024' },
            steps: { type: 'integer' },
            seed: { type: 'integer' },
            cfg_scale: { type: 'number' },
            negative_prompt: { type: 'string' },
            model: { type: 'string', ...imgEnum },
            response_format: { type: 'string', enum: ['b64_json', 'url'] }
          }
        },
        ImageResult: imageResultSchema,
        SpeechRequest: {
          type: 'object',
          required: ['input'],
          properties: {
            input: { type: 'string' },
            voice: { type: 'string', default: 'af_heart' },
            response_format: { type: 'string', enum: ['wav', 'json'], default: 'wav' }
          }
        },
        TranscriptionResult: { type: 'object', properties: { text: { type: 'string' } } },
        RequestResource: {
          type: 'object',
          description:
            'An async request, returned by `?async=true` and read via GET /v1/requests/{id}.',
          properties: {
            request_id: { type: 'string' },
            kind: {
              type: 'string',
              enum: ['chat', 'embedding', 'transcription', 'speech', 'image']
            },
            status: { type: 'string', enum: ['queued', 'running', 'completed', 'failed'] },
            created_at: { type: 'integer' },
            updated_at: { type: 'integer' },
            poll_url: { type: 'string' },
            result: {
              type: 'object',
              description: 'Present when completed — the modality payload.'
            },
            error: { $ref: '#/components/schemas/Error' }
          }
        },
        McpRequest: {
          type: 'object',
          description: 'JSON-RPC 2.0 request for the MCP endpoint.',
          required: ['jsonrpc', 'method'],
          properties: {
            jsonrpc: { type: 'string', enum: ['2.0'] },
            id: { oneOf: [{ type: 'integer' }, { type: 'string' }] },
            method: { type: 'string', enum: ['initialize', 'tools/list', 'tools/call'] },
            params: { type: 'object' }
          }
        }
      }
    }
  }
}

function b(port: number): string {
  return `http://${GATEWAY_HOST}:${port}`
}
