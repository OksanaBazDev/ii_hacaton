// FILE: workplace/src/agent/tasks/protocol.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Протокол встречи: саммари, решения, задачи, обещания — с цитатами из транскрипта.
//   SCOPE: нарезка на куски, вызов модели, проверка цитат, слияние, запись в protocol.
//   DEPENDS: src/agent/run.ts, src/db.ts
//   LINKS: docs/spec.md §6.1, docs/implementation-plan.md (P1)
// END_MODULE_CONTRACT

import { createHash } from 'node:crypto'
import type { Db } from '../../db.ts'
import { logEvent } from '../../db.ts'
import { z } from 'zod'
import { runAgent } from '../run.ts'
import { buildLearningHint, buildInstructionsHint } from '../learning.ts'

export const ProtocolItemSchema = z.object({
  text: z.string().min(1),
  quote: z.string().min(1),
})

export const ProtocolSchema = z.object({
  summary: z.string(),
  decisions: z.array(ProtocolItemSchema).default([]),
  tasks: z.array(z.object({
    title: z.string().min(1),
    assignee: z.string().nullable().optional(),
    due: z.string().nullable().optional(),
    quote: z.string().min(1),
  })).default([]),
  obligations: z.array(ProtocolItemSchema).default([]),
  meetings: z.array(z.object({
    title: z.string().min(1),
    when: z.string().nullable().optional(),
    participants: z.array(z.string()).default([]),
    quote: z.string().min(1),
  })).default([]),
  questions: z.array(z.string()).default([]),
})

export type Protocol = z.infer<typeof ProtocolSchema>

export interface TranscriptSegment {
  idx: number
  speaker: string
  text: string
}

const SYSTEM = `Ты — ИИ-помощник руководителя. Сделай разбор встречи по транскрипту.

Верни JSON:
{
  "summary": "5–8 предложений о сути встречи",
  "decisions": [{"text": "решение", "quote": "точная цитата из транскрипта"}],
  "tasks": [{"title": "задача", "assignee": "имя или null", "due": "срок или null", "quote": "точная цитата"}],
  "obligations": [{"text": "обещание", "quote": "точная цитата"}],
  "meetings": [{"title": "название встречи", "when": "2026-12-01T15:00:00+03:00 или null", "participants": ["имена"], "quote": "точная цитата"}],
  "questions": ["что осталось неясным"]
}

Правила:
- цитата обязана дословно встречаться в транскрипте, иначе элемент не включай;
- не выдумывай исполнителей и сроки: если не сказано — null;
- решения — то, что решили; задачи — что надо сделать; обещания — что кто-то обязался сделать;
- только JSON, без пояснений.`

export function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

export function verifyQuote(segments: TranscriptSegment[], quote: string): number | null {
  const needle = normalizeForMatch(quote)
  if (needle.length < 8) return null
  for (const segment of segments) {
    if (normalizeForMatch(segment.text).includes(needle)) return segment.idx
  }
  return null
}

export function chunkSegments(segments: TranscriptSegment[], maxChars = 9000): TranscriptSegment[][] {
  const chunks: TranscriptSegment[][] = []
  let current: TranscriptSegment[] = []
  let size = 0
  for (const segment of segments) {
    const line = `[${segment.idx}] ${segment.speaker}: ${segment.text}`
    if (current.length > 0 && size + line.length > maxChars) {
      chunks.push(current)
      current = []
      size = 0
    }
    current.push(segment)
    size += line.length + 1
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

function renderChunk(chunk: TranscriptSegment[]): string {
  return chunk.map((s) => `[${s.idx}] ${s.speaker}: ${s.text}`).join('\n')
}

const HOUR_WORDS: Record<string, number> = {
  ноль: 0, один: 1, одна: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7,
  восемь: 8, девять: 9, десять: 10, одиннадцать: 11, двенадцать: 12, тринадцать: 13,
  четырнадцать: 14, пятнадцать: 15, шестнадцать: 16, семнадцать: 17, восемнадцать: 18,
  девятнадцать: 19, двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50,
}

const HOUR_NAMES = Object.keys(HOUR_WORDS)
  .filter((w) => HOUR_WORDS[w] <= 23)
  .sort((a, b) => b.length - a.length)
const SPOKEN_TIME = new RegExp(
  `(?:^|[^а-я])(?:в|на|к)\\s+(${HOUR_NAMES.join('|')})(?:\\s+(тридцать|сорок|пятьдесят))?`,
)

export function parseSpokenTime(quote: string): { hours: number; minutes: number } | null {
  const text = quote.toLowerCase().replace(/ё/g, 'е')
  const numeric = /(\d{1,2})[:.](\d{2})/.exec(text)
  if (numeric) {
    const hours = Number(numeric[1])
    const minutes = Number(numeric[2])
    if (hours <= 23 && minutes <= 59) return { hours, minutes }
  }
  const match = SPOKEN_TIME.exec(text)
  if (!match) return null
  const hours = HOUR_WORDS[match[1]]
  if (hours === undefined) return null
  const minutes = match[2] ? HOUR_WORDS[match[2]] : 0
  return { hours, minutes }
}

export function resolveMeetingWhen(quote: string, meetingDate: string): string | null {
  const time = parseSpokenTime(quote)
  if (!time) return null
  const hours = String(time.hours).padStart(2, '0')
  const minutes = String(time.minutes).padStart(2, '0')
  const base = new Date(`${meetingDate}T00:00:00Z`)
  if (/послезавтра/i.test(quote)) base.setUTCDate(base.getUTCDate() + 2)
  else if (/завтра/i.test(quote)) base.setUTCDate(base.getUTCDate() + 1)
  else if (/понедельник/i.test(quote)) {
    const shift = ((1 - base.getUTCDay() + 7) % 7) || 7
    base.setUTCDate(base.getUTCDate() + shift)
  }
  const resolved = `${base.toISOString().slice(0, 10)}T${hours}:${minutes}`
  // прошедшие даты переносим на ту же неделю вперёд, чтобы встреча была актуальной
  const candidate = new Date(`${resolved}:00+03:00`)
  let guard = 0
  while (candidate.getTime() < Date.now() && guard < 8) {
    candidate.setDate(candidate.getDate() + 7)
    guard++
  }
  return `${candidate.toISOString().slice(0, 10)}T${hours}:${minutes}`
}

export function mergeProtocols(parts: Protocol[]): Protocol {
  const merged: Protocol = { summary: '', decisions: [], tasks: [], obligations: [], meetings: [], questions: [] }
  for (const part of parts) {
    merged.summary = merged.summary ? `${merged.summary}\n\n${part.summary}` : part.summary
    merged.decisions.push(...part.decisions)
    merged.tasks.push(...part.tasks)
    merged.obligations.push(...part.obligations)
    merged.meetings.push(...(part.meetings ?? []))
    merged.questions.push(...part.questions)
  }
  const seen = new Set<string>()
  merged.decisions = merged.decisions.filter((d) => {
    const key = normalizeForMatch(d.text)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return merged
}

export interface ProtocolRunResult {
  protocol: Protocol
  meetingId: string
  chunks: number
  dropped: number
  ms: number
}

export type ProtocolRunner = (input: { instructions: string; input: string }) => Promise<Protocol>

const defaultRunner: ProtocolRunner = async ({ instructions, input }) => {
  const result = await runAgent({ instructions, input, maxTurns: 1 })
  const raw = typeof result.output === 'string' ? result.output : ''
  const text = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim()
  const parsed = ProtocolSchema.safeParse(JSON.parse(text))
  if (!parsed.success) throw new Error(`protocol: неверный JSON модели: ${parsed.error.message.slice(0, 200)}`)
  return parsed.data
}

export function ensureProtocolTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS protocol (
    id         TEXT PRIMARY KEY,
    meeting_id TEXT NOT NULL,
    tenant_id  TEXT NOT NULL,
    summary    TEXT,
    payload    TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'proposed',
    created_at TEXT NOT NULL,
    protocol_no INTEGER,
    UNIQUE (meeting_id)
  )`)
  // Migration for existing DBs and stable human numbering by creation order.
  try { db.exec('ALTER TABLE protocol ADD COLUMN protocol_no INTEGER') } catch {}
  db.exec(`UPDATE protocol SET protocol_no = (
    SELECT COUNT(*) FROM protocol p2 WHERE p2.created_at <= protocol.created_at
  ) WHERE protocol_no IS NULL`)
}

export async function runProtocol(
  db: Db,
  meetingId: string,
  opts: { tenantId: string; maxChars?: number; runner?: ProtocolRunner; maxSegments?: number } = { tenantId: 'develonica' },
): Promise<ProtocolRunResult> {
  const started = Date.now()
  const rows = db.prepare(
    'SELECT idx, speaker_raw AS speaker, text FROM segment WHERE meeting_id = ? ORDER BY idx LIMIT ?',
  ).all(meetingId, opts.maxSegments ?? 400) as TranscriptSegment[]
  if (rows.length === 0) throw new Error(`нет сегментов для встречи ${meetingId}`)

  const runner = opts.runner ?? defaultRunner
  const hint = [buildLearningHint(db, opts.tenantId, 'protocol'), buildInstructionsHint(db, opts.tenantId)]
    .filter(Boolean)
    .join('\n\n')
  const instructions = hint ? `${SYSTEM}\n\n${hint}` : SYSTEM
  const chunks = chunkSegments(rows, opts.maxChars ?? 9000)
  const parts: Protocol[] = []
  for (const chunk of chunks) {
    parts.push(await runner({ instructions, input: renderChunk(chunk) }))
  }
  const merged = mergeProtocols(parts)

  // относительные даты («сегодня в 15:00», «завтра») привязываем к дате встречи
  const meetingRow = db.prepare('SELECT started_at FROM meeting WHERE id = ?').get(meetingId) as { started_at: string } | undefined
  const meetingDate = (meetingRow?.started_at ?? new Date().toISOString()).slice(0, 10)
  merged.meetings = merged.meetings.map((m) => ({
    ...m,
    when: m.when && /^\d{4}-\d{2}-\d{2}T/.test(String(m.when)) ? m.when : resolveMeetingWhen(m.quote, meetingDate),
  }))

  let dropped = 0
  const keep = <T extends { quote: string }>(item: T): boolean => {
    const ok = verifyQuote(rows, item.quote) !== null
    if (!ok) dropped++
    return ok
  }
  merged.decisions = merged.decisions.filter(keep)
  merged.obligations = merged.obligations.filter(keep)
  merged.tasks = merged.tasks.filter(keep)
  merged.meetings = merged.meetings.filter(keep)

  ensureProtocolTable(db)
  const id = `protocol:${createHash('sha1').update(meetingId).digest('hex').slice(0, 16)}`
  const nextNo = (db.prepare('SELECT COALESCE(MAX(protocol_no), 0) + 1 AS n FROM protocol').get() as { n: number }).n
  db.prepare(
    `INSERT INTO protocol(id, meeting_id, tenant_id, summary, payload, status, created_at, protocol_no)
     VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?)
     ON CONFLICT(meeting_id) DO UPDATE SET summary = excluded.summary, payload = excluded.payload`,
  ).run(id, meetingId, opts.tenantId, merged.summary, JSON.stringify(merged), new Date().toISOString(), nextNo)

  logEvent(db, 'protocol.created', { type: 'meeting', id: meetingId }, {
    chunks: chunks.length, decisions: merged.decisions.length, tasks: merged.tasks.length, dropped,
  })

  return { protocol: merged, meetingId: meetingId, chunks: chunks.length, dropped, ms: Date.now() - started }
}
