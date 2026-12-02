// FILE: workplace/src/importer.ts
// VERSION: 0.1.1
// START_MODULE_CONTRACT
//   PURPOSE: Импортирует встречу из meeting-recorder в базу рабочего места.
//   SCOPE: чтение meeting.json и transcript/segments.jsonl, нормализация спикеров, FTS и векторы.
//   DEPENDS: src/db.ts, src/embedder.ts, fs
//   LINKS: workplace-model.md §4, §6
// END_MODULE_CONTRACT

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { Db } from './db.ts'
import { prettyMeetingTitle } from './core/titles.ts'
import { logEvent, setMeta, ensureVecDim } from './db.ts'
import { attributeMeeting, calendarMatchForMeeting } from './attribution.ts'
import { readParticipants } from './participants.ts'
import { resolvePerson } from './identity.ts'
import { getEmbedder } from './embedder.ts'

interface RawSegment {
  start_sec: number
  end_sec: number
  text: string
  track?: string
  speaker?: string
}

export function personId(raw: string): string {
  const s = raw.trim().toLowerCase()
  if (s === 'вы' || s === 'you' || s === 'я') return 'self'
  return s.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
}

export function normName(raw: string): string {
  const s = raw.trim()
  return /^(вы|you|я)$/i.test(s) ? 'Я' : s
}

function resolveProject(title: string | undefined): string | null {
  const t = (title ?? '').toLowerCase()
  if (t.includes('orchestrator')) return 'alfa-orchestrator'
  if (t.includes('mindstream') || t.includes('майндстрим')) return 'alfa-mindstream'
  return null
}

export interface ImportResult {
  meetingId: string
  segments: number
  newSegments: number
  embeddedSegments: number
  persons: number
  embedder: string
}

export async function importMeeting(
  db: Db,
  folder: string,
  opts: { tenantId?: string; projectId?: string },
): Promise<ImportResult> {
  const metaPath = join(folder, 'meeting.json')
  const raw = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : {}
  const meeting = raw.meeting ?? raw
  const id: string = meeting.id ?? createHash('sha1').update(folder).digest('hex').slice(0, 16)
  const title: string | undefined = prettyMeetingTitle(meeting.title ?? '')
  const platform: string | undefined = meeting.detection?.trigger ?? meeting.platform
  const participants = readParticipants(folder)
  const domains = [...new Set(participants.map((p) => p.domain).filter((d): d is string => Boolean(d)))]

  const attr = attributeMeeting(db, id, title, platform, domains)
  const emails = participants.map((p) => p.email).filter((e): e is string => Boolean(e))
  const meetingLink = (meeting.link ?? meeting.url ?? meeting.web_url ?? null) as string | null
  const cal = calendarMatchForMeeting(db, meeting.started_at, emails, title, meetingLink)
  const tenantId = opts.tenantId ?? cal?.tenantId ?? attr.tenantId
  if (!tenantId) {
    throw new Error(`не удалось определить тенант встречи ${id} (platform=${platform ?? '—'}), укажи --tenant`)
  }
  const project = opts.projectId ?? cal?.projectId ?? (attr.tenantId === tenantId ? attr.projectId : null)
  const attrSource = opts.tenantId ? 'manual' : cal ? 'calendar' : attr.source
  const attrConfidence = opts.tenantId ? 1 : cal ? 0.95 : attr.confidence

  if (!db.prepare('SELECT 1 FROM tenant WHERE id = ?').get(tenantId)) {
    throw new Error(`неизвестный тенант: ${tenantId}`)
  }
  if (project) {
    const row = db.prepare('SELECT tenant_id FROM project WHERE id = ?').get(project) as
      | { tenant_id: string }
      | undefined
    if (!row) throw new Error(`неизвестный проект: ${project}`)
    if (row.tenant_id !== tenantId) {
      throw new Error(`проект ${project} принадлежит тенанту ${row.tenant_id}, а не ${tenantId}`)
    }
  }

  db.prepare(
    `INSERT INTO meeting(id, tenant_id, project_id, title, started_at, ended_at, platform, source_path, imported_at,
                         attribution_source, attribution_confidence, attribution_status, attribution_reason,
                         suggestion_tenant, suggestion_reason, participant_domains, participants_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       tenant_id = excluded.tenant_id,
       project_id = excluded.project_id,
       source_path = excluded.source_path,
       attribution_source = excluded.attribution_source,
       attribution_confidence = excluded.attribution_confidence,
       attribution_status = excluded.attribution_status,
       attribution_reason = excluded.attribution_reason,
       suggestion_tenant = excluded.suggestion_tenant,
       suggestion_reason = excluded.suggestion_reason,
       participant_domains = excluded.participant_domains,
       participants_json = excluded.participants_json`,
  ).run(id, tenantId, project, title ?? null, meeting.started_at ?? null, meeting.ended_at ?? null,
    platform ?? null, folder, new Date().toISOString(), attrSource, attrConfidence,
    attr.status, attr.reason, attr.suggestion?.tenantId ?? null, attr.suggestion?.reason ?? null,
    domains.join(',') || null, participants.length ? JSON.stringify(participants) : null)

  const segments: RawSegment[] = readFileSync(join(folder, 'transcript', 'segments.jsonl'), 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l))

  const existsSegment = db.prepare('SELECT 1 FROM segment WHERE id = ?')
  const insertSegment = db.prepare(
    `INSERT INTO segment(id, meeting_id, idx, start_sec, end_sec, speaker_raw, person_id, text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET person_id = excluded.person_id`,
  )
  const insertFts = db.prepare('INSERT INTO segment_fts(segment_id, text) VALUES (?, ?)')
  const insertContact = db.prepare(
    `INSERT OR IGNORE INTO contact_event(id, person_id, meeting_id, at, channel, topic)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )

  // Профили участников: уникальный человек + идентичности (почта, имя, ключ ВКС).
  const speakerToPerson = new Map<string, string>()
  db.transaction(() => {
    for (const p of participants) {
      const pid = resolvePerson(db, {
        email: p.email,
        displayName: p.displayName,
        vkKey: p.key,
        post: p.post,
        domain: p.domain,
        tenantId,
        source: 'ktalk.json',
      })
      speakerToPerson.set(p.displayName, pid)
    }
    // Свой трек подписан «Вы» — связываем его с профилем владельца, если он есть в списке.
    const selfParticipant = participants.find(
      (p) => /kotelnikov/i.test(p.email ?? '') || /kotelnikov|котельников/i.test(p.displayName),
    )
    if (selfParticipant) {
      const pid = speakerToPerson.get(selfParticipant.displayName)
      if (pid) speakerToPerson.set('Вы', pid)
    }
  })()

  const newIds: string[] = []
  const speakers = new Set<string>()

  db.transaction(() => {
    segments.forEach((s, idx) => {
      const sid = `${id}:${idx}`
      const rawSpeaker = s.speaker ?? 'unknown'
      let pid = rawSpeaker === 'Вы'
        ? (speakerToPerson.get('Вы') ?? 'self')
        : (speakerToPerson.get(rawSpeaker)
          ?? resolvePerson(db, { displayName: rawSpeaker, tenantId, source: 'segment' }))
      // Неизвестный/сам спикер не должен ронять импорт по FOREIGN KEY.
      if (pid === 'self' || !db.prepare('SELECT 1 FROM person WHERE id = ?').get(pid)) pid = null
      const isNew = !existsSegment.get(sid)
      insertSegment.run(sid, id, idx, s.start_sec, s.end_sec, rawSpeaker, pid, s.text)
      if (isNew) newIds.push(sid)
      if (pid && !speakers.has(pid)) {
        speakers.add(pid)
        insertContact.run(`${id}:contact:${pid}`, pid, id, meeting.started_at ?? new Date().toISOString(),
          meeting.detection?.trigger ?? 'meeting', title ?? null)
      }
    })
  })()

  db.transaction(() => {
    for (const sid of newIds) {
      const row = db.prepare('SELECT text FROM segment WHERE id = ?').get(sid) as { text: string }
      insertFts.run(sid, row.text)
    }
  })()

  const pending = db.prepare(
    `SELECT s.rowid AS rowid, s.text AS text
     FROM segment s LEFT JOIN segment_vec v ON v.rowid = s.rowid
     WHERE s.meeting_id = ? AND v.rowid IS NULL`,
  ).all(id) as { rowid: number; text: string }[]

  const embedder = await getEmbedder()
  ensureVecDim(db, embedder.dim)
  if (pending.length > 0) {
    const vectors = await embedder.embed(pending.map((p) => p.text))
    const insertVec = db.prepare('INSERT INTO segment_vec(rowid, embedding) VALUES (?, ?)')
    db.transaction(() => {
      // sqlite-vec 0.1.9 принимает явный rowid только как BigInt
      pending.forEach((p, i) => insertVec.run(BigInt(p.rowid), Buffer.from(vectors[i].buffer)))
    })()
    setMeta(db, 'embedder', embedder.name)
  }

  logEvent(db, 'meeting.imported', { type: 'meeting', id }, {
    segments: segments.length,
    newSegments: newIds.length,
    embedder: embedder.name,
  })

  return {
    meetingId: id,
    segments: segments.length,
    newSegments: newIds.length,
    embeddedSegments: pending.length,
    persons: speakers.size,
    embedder: embedder.name,
  }
}
