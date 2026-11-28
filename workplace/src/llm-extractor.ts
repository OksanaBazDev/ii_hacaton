// FILE: workplace/src/llm-extractor.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Извлекает предложения из расшифровки через локальную LLM (Ollama /api/chat).
//   SCOPE: батчи сегментов, JSON-ответ, валидация, дедуп, evidence.
//   DEPENDS: src/db.ts
//   LINKS: workplace-model.md §4
// END_MODULE_CONTRACT

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Db } from './db.ts'
import { assertMeetingInTenant, logEvent } from './db.ts'
import { portOpen } from './net.ts'
import { normalize } from './extractor.ts'

const KINDS = new Set(['task', 'decision', 'obligation', 'question', 'risk'])

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Сеть до облака нестабильна: повторяем батч, а не теряем его.
async function withRetry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  let last: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn()
    } catch (e) {
      last = e
      await sleep(1500 * (i + 1))
    }
  }
  throw last
}

export interface LlmOptions {
  baseUrl?: string
  model?: string
  batch?: number
  tenantId?: string
  provider?: 'ollama' | 'openai'
  apiKey?: string
}

export function readApiKey(): string | undefined {
  if (process.env.WORKPLACE_LLM_KEY) return process.env.WORKPLACE_LLM_KEY
  const file = process.env.WORKPLACE_LLM_KEY_FILE
    ?? 'C:\\Users\\IKotelnikov\\Desktop\\deepseek-proxy\\api-key.txt'
  try {
    return readFileSync(file, 'utf8').trim() || undefined
  } catch {
    return undefined
  }
}

export async function chatOpenAI(baseUrl: string, apiKey: string, model: string, system: string, user: string): Promise<string> {
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    signal: AbortSignal.timeout(120_000),
  })
  if (!res.ok) throw new Error(`llm ${res.status}: ${await res.text()}`)
  const body = (await res.json()) as { choices?: { message?: { content?: string } }[] }
  return body.choices?.[0]?.message?.content ?? ''
}

export interface LlmExtractResult {
  scanned: number
  batches: number
  created: number
  byKind: Record<string, number>
  model: string
  errors: string[]
}

interface RawSegment {
  id: string
  idx: number
  speaker_raw: string
  text: string
}

export const SYSTEM = `Ты аналитик рабочих встреч. Тебе дают фрагмент расшифровки с номерами реплик.
Извлеки: задачи (task), решения (decision), обещания (obligation), открытые вопросы (question), риски (risk).
Верни JSON-объект ровно такого вида:
{"items":[{"kind":"task","text":"краткая формулировка по-русски","segment_idx":3,"confidence":0.8}]}
Если извлекать нечего — {"items":[]}.
Правила:
- только то, что явно следует из текста, без домыслов и сроков, которых не называли;
- decision — зафиксированный выбор между вариантами: что делать, какой подход, какую технологию
  взять. Событие или договорённость о времени решением не является («встреча в понедельник» — нет);
- task — действие, которое надо выполнить;
- obligation — обещание конкретного человека;
- question — открытый вопрос, оставшийся без ответа;
- risk — угроза, проблема или ограничение;
- не извлекай приветствия, пересказ событий и общие рассуждения;
- text — одно предложение до 180 символов, без «ну», «э-э» и повторов;
- segment_idx — номер реплики, из которой это следует.`

export function parseJsonArray(content: string): unknown[] {
  const cleaned = content.replace(/```json/gi, '').replace(/```/g, '').trim()
  const objStart = cleaned.indexOf('{')
  const arrStart = cleaned.indexOf('[')
  const from = objStart >= 0 && (arrStart < 0 || objStart < arrStart) ? objStart : arrStart
  if (from < 0) return []
  const end = Math.max(cleaned.lastIndexOf('}'), cleaned.lastIndexOf(']'))
  if (end <= from) return []
  try {
    const parsed = JSON.parse(cleaned.slice(from, end + 1)) as unknown
    if (Array.isArray(parsed)) return parsed
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>
      if (typeof obj.kind === 'string') return [obj]
      for (const v of Object.values(obj)) if (Array.isArray(v)) return v
    }
    return []
  } catch {
    return []
  }
}

async function chat(baseUrl: string, model: string, system: string, user: string): Promise<string> {
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: false,
      think: false,
      format: 'json',
      options: { temperature: 0 },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    signal: AbortSignal.timeout(240_000),
  })
  if (!res.ok) throw new Error(`llm ${res.status}: ${await res.text()}`)
  const body = (await res.json()) as { message?: { content?: string } }
  return body.message?.content ?? ''
}

export async function extractMeetingLlm(
  db: Db,
  meetingId: string,
  opts: LlmOptions = {},
): Promise<LlmExtractResult> {
  const gateway = await portOpen(3461)
  const apiKey = opts.apiKey ?? (gateway ? 'local' : readApiKey())
  const provider = opts.provider
    ?? (process.env.WORKPLACE_LLM_PROVIDER as 'ollama' | 'openai' | undefined)
    ?? (gateway || apiKey ? 'openai' : 'ollama')
  if (provider === 'openai' && !apiKey) throw new Error('нет ключа для облачной LLM')
  const baseUrl = opts.baseUrl ?? process.env.WORKPLACE_LLM_URL
    ?? (provider === 'ollama'
      ? 'http://127.0.0.1:11434'
      : gateway ? 'http://127.0.0.1:3461/v1' : 'https://api.deepseek.com/v1')
  const model = opts.model ?? process.env.WORKPLACE_LLM_MODEL
    ?? (provider === 'ollama'
      ? 'hf.co/unsloth/Qwen3-4B-Instruct-2507-GGUF:Q4_K_M'
      : gateway ? 'k3' : 'deepseek-flash')
  const batchSize = opts.batch ?? 20
  if (opts.tenantId) assertMeetingInTenant(db, meetingId, opts.tenantId)

  const segments = db.prepare(
    'SELECT id, idx, speaker_raw, text FROM segment WHERE meeting_id = ? ORDER BY idx',
  ).all(meetingId) as RawSegment[]

  const insert = db.prepare(
    `INSERT OR IGNORE INTO extract(id, meeting_id, kind, payload, confidence, status, dedupe_key, created_at, extractor)
     VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, ?)`,
  )
  const evidence = db.prepare('INSERT OR IGNORE INTO evidence(extract_id, segment_id) VALUES (?, ?)')

  const byKind: Record<string, number> = {}
  const errors: string[] = []
  let created = 0
  let batches = 0

  for (let i = 0; i < segments.length; i += batchSize) {
    const batch = segments.slice(i, i + batchSize)
    const user = batch.map((s) => `[${s.idx}] ${s.speaker_raw}: ${s.text}`).join('\n')
    let items: unknown[] = []
    try {
      const raw = await withRetry(() => provider === 'openai' && apiKey
        ? chatOpenAI(baseUrl, apiKey, model, SYSTEM, user)
        : chat(baseUrl, model, SYSTEM, user))
      items = parseJsonArray(raw)
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e))
      continue
    }
    batches++

    db.transaction(() => {
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const it = item as Record<string, unknown>
        const kind = String(it.kind ?? '')
        const text = String(it.text ?? '').trim()
        const idx = Number(it.segment_idx)
        if (!KINDS.has(kind) || text.length < 6) continue
        const seg = batch.find((s) => s.idx === idx)
        if (!seg) continue
        const confidence = Math.max(0, Math.min(1, Number(it.confidence ?? 0.6)))
        const key = `${kind}|${meetingId}|${normalize(text).slice(0, 160)}`
        const id = createHash('sha1').update(key).digest('hex').slice(0, 16)
        const info = insert.run(
          id, meetingId, kind,
          JSON.stringify({ text, speaker: seg.speaker_raw, start_sec: null, segment_idx: idx }),
          confidence, key, new Date().toISOString(), `llm:${model}`,
        )
        evidence.run(id, seg.id)
        if (info.changes > 0) {
          created++
          byKind[kind] = (byKind[kind] ?? 0) + 1
        }
      }
    })()
  }

  logEvent(db, 'meeting.extracted.llm', { type: 'meeting', id: meetingId }, { created, byKind, model, errors })
  return { scanned: segments.length, batches, created, byKind, model, errors }
}
