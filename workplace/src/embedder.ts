// FILE: workplace/src/embedder.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Даёт эмбеддинги текста: локальная модель через Ollama или детерминированная заглушка.
//   SCOPE: выбор провайдера, батчирование, единая размерность 1024.
//   DEPENDS: fetch (node), OLLAMA_HOST
//   LINKS: workplace-model.md §9
// END_MODULE_CONTRACT

export interface Embedder {
  name: string
  dim: number
  embed(texts: string[]): Promise<Float32Array[]>
}

import { portOpen } from './net.ts'

const DIM = Number(process.env.WORKPLACE_EMBED_DIM ?? 1024)

function fnv1a(text: string, seed: number): number {
  let h = seed >>> 0
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

// Детерминированная заглушка: одинаковый текст -> одинаковый вектор.
// Нужна, чтобы конвейер и индексы работали без модели. Для поиска по смыслу не годится.
export class StubEmbedder implements Embedder {
  name = 'stub-v1'
  dim = DIM
  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      const v = new Float32Array(DIM)
      const tokens = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
      for (const t of tokens) {
        v[fnv1a(t, 2166136261) % DIM] += 1
        v[fnv1a(t, 2166136262) % DIM] += 0.5
      }
      let norm = 0
      for (let i = 0; i < DIM; i++) norm += v[i] * v[i]
      norm = Math.sqrt(norm) || 1
      for (let i = 0; i < DIM; i++) v[i] /= norm
      return v
    })
  }
}

export class OllamaEmbedder implements Embedder {
  name: string
  dim = DIM
  private baseUrl: string
  private model: string

  constructor(model = 'bge-m3', baseUrl = process.env.OLLAMA_HOST ?? 'http://127.0.0.1:11434') {
    this.model = model
    this.baseUrl = baseUrl.replace(/\/$/, '')
    this.name = `ollama:${model}`
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = []
    for (let i = 0; i < texts.length; i += 16) {
      const batch = texts.slice(i, i + 16)
      const res = await fetch(`${this.baseUrl}/api/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.model, input: batch }),
      })
      if (!res.ok) throw new Error(`ollama embed: ${res.status} ${await res.text()}`)
      const body = (await res.json()) as { embeddings: number[][] }
      for (const e of body.embeddings) out.push(Float32Array.from(e))
    }
    return out
  }
}

export class OpenAiEmbedder implements Embedder {
  name: string
  dim: number
  private baseUrl: string
  private model: string
  private apiKey: string

  constructor(opts: { baseUrl: string; model: string; apiKey: string; dim?: number }) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '')
    this.model = opts.model
    this.apiKey = opts.apiKey
    this.dim = opts.dim ?? DIM
    this.name = `openai:${opts.model}`
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = []
    for (let i = 0; i < texts.length; i += 32) {
      const batch = texts.slice(i, i + 32)
      const res = await fetch(`${this.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ model: this.model, input: batch }),
        signal: AbortSignal.timeout(60_000),
      })
      if (!res.ok) throw new Error(`embed ${res.status}: ${await res.text()}`)
      const body = (await res.json()) as { data: { embedding: number[] }[] }
      for (const d of body.data) out.push(Float32Array.from(d.embedding))
    }
    return out
  }
}

export async function getEmbedder(): Promise<Embedder> {
  const explicit = process.env.WORKPLACE_EMBEDDER
  if (explicit === 'stub') return new StubEmbedder()
  if (explicit === 'openai') {
    const baseUrl = process.env.WORKPLACE_EMBED_URL
    const model = process.env.WORKPLACE_EMBED_MODEL
    const apiKey = process.env.WORKPLACE_EMBED_KEY
    if (!baseUrl || !model || !apiKey) throw new Error('для WORKPLACE_EMBEDDER=openai нужны URL, MODEL и KEY')
    return new OpenAiEmbedder({ baseUrl, model, apiKey })
  }

  // Локальный шлюз с bge-m3: самый быстрый и доступный путь.
  if (await portOpen(3461)) {
    return new OpenAiEmbedder({
      baseUrl: process.env.WORKPLACE_EMBED_URL ?? 'http://127.0.0.1:3461/v1',
      model: process.env.WORKPLACE_EMBED_MODEL ?? 'bge_m3_embed',
      apiKey: process.env.WORKPLACE_EMBED_KEY ?? 'local',
    })
  }

  const model = process.env.WORKPLACE_EMBEDDER_MODEL ?? 'bge-m3'
  try {
    const res = await fetch(`${(process.env.OLLAMA_HOST ?? 'http://127.0.0.1:11434').replace(/\/$/, '')}/api/tags`, {
      signal: AbortSignal.timeout(1500),
    })
    if (!res.ok) throw new Error(String(res.status))
    const body = (await res.json()) as { models?: { name: string }[] }
    const has = (body.models ?? []).some((m) => m.name === model || m.name.startsWith(`${model}:`))
    if (has) return new OllamaEmbedder(model)
  } catch {
    // нет ollama или нет модели — пробуем облако, иначе заглушка
  }

  const baseUrl = process.env.WORKPLACE_EMBED_URL
  const cloudModel = process.env.WORKPLACE_EMBED_MODEL
  const apiKey = process.env.WORKPLACE_EMBED_KEY
  if (baseUrl && cloudModel && apiKey) return new OpenAiEmbedder({ baseUrl, model: cloudModel, apiKey })

  return new StubEmbedder()
}
