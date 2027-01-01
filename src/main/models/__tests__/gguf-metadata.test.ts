import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chatTemplateDeclaresTools, readGgufTemplateTraits } from '../gguf-metadata'

// --- Minimal GGUF (v3) byte-builder, so the parser is tested against real bytes, not a fake. ---
const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n)
  return b
}
const u64 = (n: number): Buffer => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(n))
  return b
}
const gstr = (s: string): Buffer => {
  const body = Buffer.from(s, 'utf8')
  return Buffer.concat([u64(body.length), body])
}
const kvString = (key: string, val: string): Buffer =>
  Buffer.concat([gstr(key), u32(8 /* STRING */), gstr(val)])
const buildGguf = (kvs: Buffer[], version = 3): Buffer =>
  Buffer.concat([
    Buffer.from('GGUF', 'ascii'),
    u32(version),
    u64(0 /* tensors */),
    u64(kvs.length),
    ...kvs
  ])

describe('tool-calling detection from the chat template', () => {
  it('reads tools from templates that wire up tool calling, and not from plain ones', () => {
    const toolTemplate =
      '{% if tools %}{% for t in tools %}{{ t.function.name }}{% endfor %}{% endif %}' +
      '{% if message.tool_calls %}<tool_call>{% endif %}'
    const plainTemplate = '{% for m in messages %}{{ m.role }}: {{ m.content }}{% endfor %}'
    expect(chatTemplateDeclaresTools(toolTemplate)).toBe(true)
    expect(chatTemplateDeclaresTools(plainTemplate)).toBe(false)
  })
})

describe('readGgufTemplateTraits (real temp file, real fs)', () => {
  const withFile = async (bytes: Buffer, run: (p: string) => Promise<void>): Promise<void> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gguf-traits-'))
    const p = path.join(dir, 'model.gguf')
    try {
      fs.writeFileSync(p, bytes)
      await run(p)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  it('reads tool calling and a thinking control off the template on disk', async () => {
    const template =
      '{% if enable_thinking %}<think>{% endif %}{% for t in tools %}{{ t.name }}{% endfor %}'
    await withFile(buildGguf([kvString('tokenizer.chat_template', template)]), async (p) => {
      expect(readGgufTemplateTraits(p)).toEqual({
        tools: true,
        reasoning: true,
        thinking: 'enable-thinking'
      })
    })
  })

  it('reports neither trait for a plain chat template', async () => {
    const template = '{% for m in messages %}{{ m.role }}: {{ m.content }}{% endfor %}'
    await withFile(buildGguf([kvString('tokenizer.chat_template', template)]), async (p) => {
      expect(readGgufTemplateTraits(p)).toEqual({
        tools: false,
        reasoning: false,
        thinking: 'none'
      })
    })
  })

  it('is unknown (null), not false, when there is no template or no file', async () => {
    await withFile(buildGguf([kvString('general.architecture', 'llama')]), async (p) => {
      expect(readGgufTemplateTraits(p)).toBeNull()
    })
    expect(readGgufTemplateTraits(path.join(os.tmpdir(), 'no-such-model.gguf'))).toBeNull()
  })

  it('reads a new file version again instead of serving the cached answer', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gguf-traits-'))
    const p = path.join(dir, 'model.gguf')
    try {
      fs.writeFileSync(p, buildGguf([kvString('tokenizer.chat_template', '{{ m.content }}')]))
      expect(readGgufTemplateTraits(p)).toEqual({
        tools: false,
        reasoning: false,
        thinking: 'none'
      })
      fs.writeFileSync(
        p,
        buildGguf([kvString('tokenizer.chat_template', '{% for t in tools %}{% endfor %}x')])
      )
      fs.utimesSync(p, new Date(), new Date(Date.now() + 5_000))
      expect(readGgufTemplateTraits(p)).toEqual({
        tools: true,
        reasoning: false,
        thinking: 'none'
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
