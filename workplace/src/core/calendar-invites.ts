// FILE: workplace/src/core/calendar-invites.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Триггеры на входящие приглашения: сигнал, решение и варианты времени с учётом защиты 1:1/стратегии.
//   SCOPE: определение входящего приглашения, подбор свободных слотов, запись сигнала и решения триажа.
//   DEPENDS: src/db.ts, src/ingest/signals.ts, src/ingest/calendar.ts, src/agent/tasks/triage.ts (таблица)
//   LINKS: src/agent/tasks/day-plan.ts (защищённые блоки), scripts/scheduler.ts
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { logEvent } from '../db.ts'
import { storeSignal } from '../ingest/signals.ts'
import { ensureTriageTable } from '../agent/tasks/triage.ts'
import type { CalendarEvent } from '../ingest/calendar.ts'

const SLOT_MS = 30 * 60_000
const MOSCOW_OFFSET_MS = 3 * 60 * 60_000
const PROTECTED_TITLE = /(^|\b)(1\s*:\s*1|one[- ]on[- ]one|стратег|фокус|защищ)/iu

export function isProtectedTitle(title: string): boolean {
  return PROTECTED_TITLE.test(title)
}

export function isIncomingInvite(event: CalendarEvent, ownerEmail: string, now: Date = new Date()): boolean {
  if (!event.organizer) return false
  if (event.organizer.toLowerCase() === ownerEmail.toLowerCase()) return false
  const invited = event.attendees.some((a) => a.toLowerCase().includes(ownerEmail.toLowerCase()))
  if (!invited) return false
  return Date.parse(event.start) > now.getTime()
}

function overlapsAny(start: number, end: number, busy: { start: number; end: number }[]): boolean {
  return busy.some((b) => start < b.end && end > b.start)
}

// Свободные слоты по 30 минут в рабочие часы 10:00–18:00 МСК на 7 дней вперёд.
export function suggestSlots(events: CalendarEvent[], from: Date = new Date(), count = 3): string[] {
  const busy = events
    .map((e) => ({ start: Date.parse(e.start), end: Date.parse(e.end) }))
    .filter((b) => Number.isFinite(b.start) && Number.isFinite(b.end))
  const slots: string[] = []
  const dayStart = new Date(from.getTime())
  dayStart.setUTCHours(0, 0, 0, 0)
  for (let day = 0; day < 7 && slots.length < count; day++) {
    for (let minute = 10 * 60; minute <= 17 * 60 + 30 && slots.length < count; minute += 30) {
      const startUtc = dayStart.getTime() + day * 86_400_000 + (minute - MOSCOW_OFFSET_MS / 60_000) * 60_000
      if (startUtc <= from.getTime()) continue
      const endUtc = startUtc + SLOT_MS
      if (overlapsAny(startUtc, endUtc, busy)) continue
      slots.push(new Date(startUtc).toISOString())
    }
  }
  return slots
}

export interface InviteScanResult {
  incoming: number
  signals: number
  decisions: number
  items: {
    signalId: string
    decisionId: string
    uid: string
    summary: string
    start: string
    conflict: boolean
    proposedStart: string | null
    proposedEnd: string | null
  }[]
}

export function ensureInviteColumns(db: Db): void {
  const columns = (db.prepare('PRAGMA table_info(triage_decision)').all() as { name: string }[]).map((c) => c.name)
  if (!columns.includes('proposed_start')) db.exec('ALTER TABLE triage_decision ADD COLUMN proposed_start TEXT')
  if (!columns.includes('proposed_end')) db.exec('ALTER TABLE triage_decision ADD COLUMN proposed_end TEXT')
}

function ensureDecisionColumns(db: Db): void {
  ensureInviteColumns(db)
}

export function scanInvites(db: Db, tenantId: string, events: CalendarEvent[], ownerEmail: string): InviteScanResult {
  ensureTriageTable(db)
  ensureDecisionColumns(db)
  const incoming = events.filter((e) => isIncomingInvite(e, ownerEmail))
  let signals = 0
  let decisions = 0
  const items: InviteScanResult['items'] = []
  const now = new Date().toISOString()
  for (const event of incoming) {
    const externalId = `invite:${event.uid}:${event.start}`
    const stored = storeSignal(db, {
      channel: 'calendar',
      externalId,
      tenantId,
      author: event.organizer ?? '',
      subject: `Приглашение: ${event.summary}`,
      body: `${new Date(event.start).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })}–${new Date(event.end).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow' })}\nУчастники: ${event.attendees.join(', ')}`,
      receivedAt: now,
      meta: { start: event.start, end: event.end, organizer: event.organizer, attendees: event.attendees, protected: isProtectedTitle(event.summary) },
    })
    if (!stored.isNew) continue
    signals++
    const slots = suggestSlots(events, new Date())
    const start = Date.parse(event.start)
    const end = Date.parse(event.end)
    const conflict = isProtectedTitle(event.summary) || events.some((other) => {
      if (other.uid === event.uid) return false
      const os = Date.parse(other.start)
      const oe = Date.parse(other.end)
      return Number.isFinite(os) && os < end && oe > start
    })
    const action = slots.length > 0 ? 'предложить_время' : 'принять'
    const reason = slots.length
      ? `Время занято или защищено. Свободно: ${slots.map((s) => new Date(s).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })).join('; ')}`
      : 'Свободного времени не нашлось — принять как есть или обсудить вручную'
    db.prepare(
      `INSERT INTO triage_decision(id, signal_id, tenant_id, action, assignee, reason, sensitive, rule_id, source, status, created_at, proposed_start, proposed_end)
       VALUES (?, ?, ?, ?, NULL, ?, 0, NULL, 'calendar', 'proposed', ?, ?, ?)
       ON CONFLICT(signal_id) DO UPDATE SET action = excluded.action, reason = excluded.reason, status = 'proposed',
         proposed_start = excluded.proposed_start, proposed_end = excluded.proposed_end`,
    ).run(`triage:${stored.id.slice(-16)}`, stored.id, tenantId, action, reason, now, slots[0] ?? null, slots[0] ? new Date(Date.parse(slots[0]) + 30 * 60_000).toISOString() : null)
    decisions++
    items.push({
      signalId: stored.id,
      decisionId: `triage:${stored.id.slice(-16)}`,
      uid: event.uid,
      summary: event.summary,
      start: event.start,
      conflict,
      proposedStart: slots[0] ?? null,
      proposedEnd: slots[0] ? new Date(Date.parse(slots[0]) + 30 * 60_000).toISOString() : null,
    })
    logEvent(db, 'calendar.invite', { type: 'signal', id: stored.id }, { action, slots: slots.length })
  }
  return { incoming: incoming.length, signals, decisions, items }
}
