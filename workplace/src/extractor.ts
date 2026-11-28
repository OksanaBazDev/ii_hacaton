// FILE: workplace/src/extractor.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Превращает сегменты расшифровки в предложения (extract) по правилам.
//   SCOPE: классификация по речевым маркерам, дедуп, привязка evidence.
//   DEPENDS: src/db.ts
//   LINKS: workplace-model.md §4
// END_MODULE_CONTRACT

import { createHash } from 'node:crypto'
import type { Db } from './db.ts'
import { assertMeetingInTenant, logEvent } from './db.ts'

interface Rule {
  kind: string
  cues: string[]
  base: number
}

const RULES: Rule[] = [
  { kind: 'decision', cues: ['решили', 'договорились', 'приняли решение', 'порешили', 'останавливаемся на'], base: 0.8 },
  { kind: 'obligation', cues: ['я пришлю', 'я сделаю', 'я подготовлю', 'обещаю', 'скину', 'я напишу', 'пришлю', 'сделаю до'], base: 0.7 },
  { kind: 'risk', cues: ['риск', 'проблема', 'не получится', 'может сломаться', 'узкое место'], base: 0.65 },
  { kind: 'task', cues: ['надо', 'нужно', 'сделай', 'сделаем', 'подготовь', 'проверь', 'создай', 'напиши', 'отправь', 'посмотри'], base: 0.6 },
]

export function normalize(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ')
}

export function classify(text: string): { kind: string; confidence: number } | null {
  const t = normalize(text)
  if (t.length < 25) return null
  for (const rule of RULES) {
    if (rule.cues.some((c) => t.includes(c))) {
      return { kind: rule.kind, confidence: Math.min(0.95, rule.base + (t.length > 120 ? 0.05 : 0)) }
    }
  }
  // Вопрос — только содержательный: короткие «Угу?» и «Да?» не нужны.
  if (text.trim().endsWith('?') && t.length >= 40) {
    return { kind: 'question', confidence: 0.45 }
  }
  return null
}

export interface ExtractResult {
  scanned: number
  created: number
  byKind: Record<string, number>
}

export function extractMeeting(
  db: Db,
  meetingId: string,
  extractor = 'rules-v0',
  tenantId?: string,
): ExtractResult {
  if (tenantId) assertMeetingInTenant(db, meetingId, tenantId)
  const segments = db.prepare(
    `SELECT id, speaker_raw, start_sec, end_sec, text FROM segment WHERE meeting_id = ? ORDER BY idx`,
  ).all(meetingId) as {
    id: string; speaker_raw: string; start_sec: number; end_sec: number; text: string
  }[]

  const insert = db.prepare(
    `INSERT OR IGNORE INTO extract(id, meeting_id, kind, payload, confidence, status, dedupe_key, created_at, extractor)
     VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, ?)`,
  )
  const evidence = db.prepare('INSERT OR IGNORE INTO evidence(extract_id, segment_id) VALUES (?, ?)')
  const byKind: Record<string, number> = {}
  let created = 0

  db.transaction(() => {
    for (const s of segments) {
      const cls = classify(s.text)
      if (!cls) continue
      const key = `${cls.kind}|${meetingId}|${normalize(s.text).slice(0, 160)}`
      const id = createHash('sha1').update(key).digest('hex').slice(0, 16)
      const info = insert.run(
        id, meetingId, cls.kind,
        JSON.stringify({ text: s.text, speaker: s.speaker_raw, start_sec: s.start_sec, end_sec: s.end_sec }),
        cls.confidence, key, new Date().toISOString(), extractor,
      )
      evidence.run(id, s.id)
      if (info.changes > 0) {
        created++
        byKind[cls.kind] = (byKind[cls.kind] ?? 0) + 1
      }
    }
  })()

  logEvent(db, 'meeting.extracted', { type: 'meeting', id: meetingId }, { created, byKind })
  return { scanned: segments.length, created, byKind }
}

export function acceptExtract(db: Db, extractId: string, tenantId?: string): string {
  const ex = db.prepare('SELECT * FROM extract WHERE id = ?').get(extractId) as
    | { id: string; meeting_id: string; kind: string; payload: string; status: string }
    | undefined
  if (!ex) throw new Error(`extract не найден: ${extractId}`)
  if (tenantId) assertMeetingInTenant(db, ex.meeting_id, tenantId)
  if (ex.status !== 'proposed') return ex.status

  const payload = JSON.parse(ex.payload) as { text: string; speaker?: string; start_sec?: number }
  const meeting = db.prepare('SELECT project_id, tenant_id, title, started_at FROM meeting WHERE id = ?').get(ex.meeting_id) as
    | { project_id: string | null; tenant_id: string | null; title: string | null; started_at: string | null }
    | undefined
  const projectId = meeting?.project_id ?? null
  const ownerTenant = meeting?.tenant_id ?? null
  const now = new Date().toISOString()

  db.transaction(() => {
    if (ex.kind === 'task') {
      db.prepare(
        `INSERT OR IGNORE INTO task(id, tenant_id, project_id, title, description, status, priority,
           created_at, updated_at, source_extract_id)
         VALUES (?, ?, ?, ?, ?, 'open', 'normal', ?, ?, ?)`,
      ).run(ex.id, ownerTenant, projectId, payload.text.slice(0, 500),
        `Из встречи «${meeting?.title ?? '—'}» ${(meeting?.started_at ?? '').slice(0, 10)}`, now, now, ex.id)
    } else if (ex.kind === 'decision') {
      db.prepare(`INSERT OR IGNORE INTO decision(id, project_id, title, context, decided_at, status, source_extract_id) VALUES (?, ?, ?, ?, ?, 'active', ?)`)
        .run(ex.id, projectId, payload.text.slice(0, 500), payload.text, new Date().toISOString(), ex.id)
    } else if (ex.kind === 'obligation') {
      db.prepare(`INSERT OR IGNORE INTO obligation(id, project_id, from_person, what, status, source_extract_id) VALUES (?, ?, ?, ?, 'open', ?)`)
        .run(ex.id, projectId, payload.speaker ?? null, payload.text.slice(0, 500), ex.id)
    }
    db.prepare(`UPDATE extract SET status = 'accepted', decided_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), ex.id)
    db.prepare('INSERT INTO label(entity_type, entity_id, dimension, value) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
      .run('extract', ex.id, 'kind', ex.kind)
  })()

  logEvent(db, 'extract.accepted', { type: 'extract', id: ex.id }, { kind: ex.kind })
  return 'accepted'
}

export function rejectExtract(db: Db, extractId: string, tenantId?: string): void {
  if (tenantId) {
    const ex = db.prepare('SELECT meeting_id FROM extract WHERE id = ?').get(extractId) as
      | { meeting_id: string }
      | undefined
    if (ex) assertMeetingInTenant(db, ex.meeting_id, tenantId)
  }
  db.prepare(`UPDATE extract SET status = 'rejected', decided_at = ? WHERE id = ? AND status = 'proposed'`)
    .run(new Date().toISOString(), extractId)
  logEvent(db, 'extract.rejected', { type: 'extract', id: extractId })
}
