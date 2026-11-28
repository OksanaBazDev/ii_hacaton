// FILE: workplace/src/attribution.ts
// VERSION: 0.2.0
// START_MODULE_CONTRACT
//   PURPOSE: Определяет тенант и проект встречи и честно помечает неоднозначные случаи.
//   SCOPE: переопределение, платформа ВКС, заголовок, подсказка по спикерам; статус auto/needs_review.
//   DEPENDS: src/db.ts
//   LINKS: workplace-model.md §10
// END_MODULE_CONTRACT

import type { Db } from './db.ts'
import { tenantByDomain } from './participants.ts'

export type AttributionStatus = 'auto' | 'needs_review'

export interface Suggestion {
  tenantId: string
  score: number
  reason: string
}

export interface Attribution {
  tenantId: string | null
  projectId: string | null
  source: 'override' | 'email' | 'platform' | 'speakers' | 'title' | 'nearest' | 'calendar' | 'none'
  confidence: number
  status: AttributionStatus
  reason: string
  suggestion?: Suggestion
}

const PLATFORM_TENANT: Record<string, string> = {
  dion: 'develonica',
  ktalk: 'alfa',
}

const TITLE_PROJECT: { pattern: RegExp; tenantId: string; projectId: string }[] = [
  { pattern: /orchestrator/i, tenantId: 'alfa', projectId: 'alfa-orchestrator' },
  { pattern: /mindstream|майндстрим/i, tenantId: 'alfa', projectId: 'alfa-mindstream' },
]

function projectForTitle(title: string): { tenantId: string; projectId: string } | null {
  return TITLE_PROJECT.find((rule) => rule.pattern.test(title)) ?? null
}

export interface CalendarMatch {
  tenantId: string
  projectId: string | null
  reason: string
  overlap: number
}

// Сопоставление встречи с календарём: время ±20 минут и общие участники.
export function calendarMatchForMeeting(
  db: Db,
  startedAt: string | null | undefined,
  emails: string[],
  title?: string,
  link?: string | null,
): CalendarMatch | null {
  if (link) {
    const byLink = db.prepare('SELECT tenant_id, summary FROM calendar_event WHERE link = ? LIMIT 1').get(link) as
      | { tenant_id: string; summary: string }
      | undefined
    if (byLink) {
      const project = projectForTitle(byLink.summary) ?? (title ? projectForTitle(title) : null)
      return {
        tenantId: project?.tenantId ?? byLink.tenant_id,
        projectId: project?.projectId ?? null,
        reason: `календарь по ссылке: «${byLink.summary}»`,
        overlap: 0,
      }
    }
  }
  if (!startedAt || emails.length === 0) return null
  const start = Date.parse(startedAt)
  if (!Number.isFinite(start)) return null
  const from = new Date(start - 20 * 60_000).toISOString()
  const to = new Date(start + 20 * 60_000).toISOString()
  const rows = db.prepare(
    `SELECT tenant_id, summary, attendees FROM calendar_event
     WHERE start_at >= ? AND start_at <= ? LIMIT 50`,
  ).all(from, to) as { tenant_id: string; summary: string; attendees: string }[]
  let best: CalendarMatch | null = null
  for (const row of rows) {
    const attendees = JSON.parse(row.attendees || '[]') as string[]
    const overlap = attendees.filter((email) => emails.some((e) => e.toLowerCase() === email.toLowerCase())).length
    if (overlap === 0) continue
    const project = projectForTitle(row.summary) ?? (title ? projectForTitle(title) : null)
    const match: CalendarMatch = {
      tenantId: project?.tenantId ?? row.tenant_id,
      projectId: project?.projectId ?? null,
      reason: `календарь: «${row.summary}», общих участников ${overlap}`,
      overlap,
    }
    if (!best || match.overlap > best.overlap) best = match
  }
  return best
}

// Подсказка по спикерам: с кем этот человек уже встречался в однозначно размеченных встречах.
function speakerHint(db: Db, meetingId: string): { tenantId: string; overlap: number } | null {
  const speakers = db.prepare(
    "SELECT DISTINCT speaker_raw FROM segment WHERE meeting_id = ? AND speaker_raw IS NOT NULL AND speaker_raw <> 'Вы'",
  ).all(meetingId) as { speaker_raw: string }[]
  if (speakers.length === 0) return null

  const names = speakers.map((s) => s.speaker_raw)
  const placeholders = names.map(() => '?').join(',')
  const row = db.prepare(
    `SELECT m.tenant_id AS tenant, COUNT(DISTINCT s.speaker_raw) AS overlap
     FROM segment s JOIN meeting m ON m.id = s.meeting_id
     WHERE s.speaker_raw IN (${placeholders})
       AND m.id <> ? AND m.tenant_id IS NOT NULL AND m.attribution_status = 'auto'
     GROUP BY m.tenant_id ORDER BY overlap DESC LIMIT 1`,
  ).get(...names, meetingId) as { tenant: string; overlap: number } | undefined

  return row && row.overlap > 0 ? { tenantId: row.tenant, overlap: row.overlap } : null
}

// Ближайшее предложение: к каким встречам этот разговор семантически ближе всего.
function nearestSuggestion(db: Db, meetingId: string): Suggestion | null {
  try {
    const samples = db.prepare(
      `SELECT v.embedding AS emb FROM segment_vec v JOIN segment s ON s.rowid = v.rowid
       WHERE s.meeting_id = ? LIMIT 8`,
    ).all(meetingId) as { emb: Buffer }[]
    if (samples.length === 0) return null

    const votes = new Map<string, number>()
    for (const s of samples) {
      const neighbours = db.prepare(
        'SELECT rowid, distance FROM segment_vec WHERE embedding MATCH ? AND k = 5',
      ).all(s.emb) as { rowid: number; distance: number }[]
      for (const n of neighbours) {
        const row = db.prepare(
          `SELECT m.tenant_id AS tenant FROM segment s JOIN meeting m ON m.id = s.meeting_id
           WHERE s.rowid = ? AND m.tenant_id IS NOT NULL`,
        ).get(n.rowid) as { tenant: string } | undefined
        if (row?.tenant) votes.set(row.tenant, (votes.get(row.tenant) ?? 0) + 1 / (1 + n.distance))
      }
    }
    if (votes.size === 0) return null
    const [tenantId, score] = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]
    return { tenantId, score, reason: `ближайшие по смыслу сегменты — из тенанта ${tenantId}` }
  } catch {
    return null
  }
}

export function attributeMeeting(
  db: Db,
  meetingId: string,
  title: string | null | undefined,
  platform: string | null | undefined,
  domains: string[] = [],
): Attribution {
  const override = db.prepare(
    'SELECT tenant_id, project_id FROM meeting_tenant_override WHERE meeting_id = ?',
  ).get(meetingId) as { tenant_id: string; project_id: string | null } | undefined

  if (override) {
    return {
      tenantId: override.tenant_id,
      projectId: override.project_id,
      source: 'override',
      confidence: 1,
      status: 'auto',
      reason: 'размечено вручную',
    }
  }

  const byPlatform = platform ? PLATFORM_TENANT[platform] : undefined
  const byTitle = TITLE_PROJECT.find((r) => r.pattern.test(title ?? ''))
  const byEmail = domains.length > 0 ? tenantByDomain(domains) : null

  // Почта участников — самый сильный сигнал после ручной разметки.
  if (byEmail) {
    const projectId = byTitle && byTitle.tenantId === byEmail ? byTitle.projectId : null
    if (byPlatform && byPlatform !== byEmail) {
      return {
        tenantId: byEmail,
        projectId,
        source: 'email',
        confidence: 0.7,
        status: 'needs_review',
        reason: `почта участников (${domains.join(', ')}) указывает на ${byEmail}, а платформа ${platform} — на ${byPlatform}`,
      }
    }
    return {
      tenantId: byEmail,
      projectId,
      source: 'email',
      confidence: 0.95,
      status: 'auto',
      reason: `почта участников: ${domains.join(', ')}`,
    }
  }

  if (byPlatform) {
    // Конфликт: заголовок указывает на другой тенант — это вопрос, а не догадка.
    if (byTitle && byTitle.tenantId !== byPlatform) {
      return {
        tenantId: byPlatform,
        projectId: null,
        source: 'platform',
        confidence: 0.5,
        status: 'needs_review',
        reason: `платформа ${platform} → ${byPlatform}, но заголовок «${title}» указывает на ${byTitle.tenantId}`,
      }
    }
    return {
      tenantId: byPlatform,
      projectId: byTitle && byTitle.tenantId === byPlatform ? byTitle.projectId : null,
      source: 'platform',
      confidence: 0.85,
      status: 'auto',
      reason: `платформа ${platform}`,
    }
  }

  const hint = speakerHint(db, meetingId)
  if (hint) {
    return {
      tenantId: hint.tenantId,
      projectId: null,
      source: 'speakers',
      confidence: 0.5,
      status: 'needs_review',
      reason: `${hint.overlap} спикер(ов) уже встречались в тенанте ${hint.tenantId}, но платформа неизвестна`,
      suggestion: {
        tenantId: hint.tenantId,
        score: hint.overlap,
        reason: `эти люди уже были во встречах тенанта ${hint.tenantId}`,
      },
    }
  }

  if (byTitle) {
    const near = nearestSuggestion(db, meetingId)
    return {
      tenantId: byTitle.tenantId,
      projectId: byTitle.projectId,
      source: 'title',
      confidence: 0.4,
      status: 'needs_review',
      reason: `только заголовок «${title}»`,
      suggestion: near ?? undefined,
    }
  }

  const near = nearestSuggestion(db, meetingId)
  return {
    tenantId: null,
    projectId: null,
    source: near ? 'nearest' : 'none',
    confidence: 0,
    status: 'needs_review',
    reason: near
      ? 'нет прямых сигналов, но есть близкие по смыслу встречи'
      : 'нет сигналов: платформа неизвестна, заголовок ничего не говорит, спикеры новые',
    suggestion: near ?? undefined,
  }
}

export function applyAttribution(db: Db, meetingId: string): Attribution {
  const row = db.prepare('SELECT title, platform, participant_domains FROM meeting WHERE id = ?').get(meetingId) as
    | { title: string | null; platform: string | null; participant_domains: string | null }
    | undefined
  if (!row) throw new Error(`встреча не найдена: ${meetingId}`)

  const domains = (row.participant_domains ?? '').split(',').map((d) => d.trim()).filter(Boolean)
  const a = attributeMeeting(db, meetingId, row.title, row.platform, domains)
  db.prepare(
    `UPDATE meeting SET tenant_id = ?, project_id = ?, attribution_source = ?,
       attribution_confidence = ?, attribution_status = ?, attribution_reason = ?,
       suggestion_tenant = ?, suggestion_reason = ?
     WHERE id = ?`,
  ).run(a.tenantId, a.projectId, a.source, a.confidence, a.status, a.reason,
    a.suggestion?.tenantId ?? null, a.suggestion?.reason ?? null, meetingId)
  db.prepare('INSERT INTO event(at, type, entity_type, entity_id, payload) VALUES (?, ?, ?, ?, ?)')
    .run(new Date().toISOString(), 'meeting.attributed', 'meeting', meetingId, JSON.stringify(a))
  return a
}
