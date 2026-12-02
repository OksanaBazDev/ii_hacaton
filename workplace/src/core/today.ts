import type { Db } from '../db.ts'
import { eventsForDay } from '../ingest/calendar-store.ts'
import { prettyMeetingTitle } from './titles.ts'

export interface TodayEvent {
  start: string
  end: string
  summary: string
  source: 'calendar' | 'meeting'
}

export interface TodayTask {
  title: string
  status: string
}

export interface TodayDecision {
  subject: string
  action: string
}

export interface TodaySnapshot {
  date: string
  events: TodayEvent[]
  tasks: TodayTask[]
  decisions: TodayDecision[]
}

const MOSCOW_TZ = 'Europe/Moscow'

function moscowTime(iso: string): string {
  return new Intl.DateTimeFormat('ru-RU', {
    hour: '2-digit', minute: '2-digit', timeZone: MOSCOW_TZ,
  }).format(new Date(iso))
}

/**
 * Real-day slice: calendar events + recorded meetings + tasks due today + pending decisions.
 * Seed calendar events and seed meetings are de-duplicated by time+title.
 */
export function todaySnapshot(db: Db, tenantId: string, date: string): TodaySnapshot {
  const calendar = eventsForDay(db, tenantId, date)
  const events: TodayEvent[] = calendar.map((e) => ({
    start: e.start, end: e.end, summary: prettyMeetingTitle(e.summary), source: 'calendar',
  }))
  const seen = new Set(events.map((e) => `${e.start.slice(0, 16)}|${e.summary}`))

  const meetings = db.prepare(
    `SELECT title, started_at, ended_at FROM meeting
      WHERE tenant_id = ? AND date(datetime(started_at, '+3 hours')) = ?
      ORDER BY started_at ASC`,
  ).all(tenantId, date) as { title: string; started_at: string; ended_at: string }[]

  for (const m of meetings) {
    const key = `${m.started_at.slice(0, 16)}|${m.title}`
    if (seen.has(key)) continue
    seen.add(key)
    events.push({ start: m.started_at, end: m.ended_at, summary: m.title, source: 'meeting' })
  }

  const tasks = db.prepare(
    `SELECT title, status FROM task
      WHERE tenant_id = ? AND due = ? AND status NOT IN ('done', 'cancelled')
      ORDER BY CASE status WHEN 'in_progress' THEN 0 WHEN 'open' THEN 1 ELSE 2 END, created_at DESC
      LIMIT 10`,
  ).all(tenantId, date) as TodayTask[]

  const decisions = db.prepare(
    `SELECT s.subject AS subject, d.action AS action
       FROM triage_decision d JOIN source_signal s ON s.id = d.signal_id
      WHERE d.tenant_id = ? AND d.status = 'proposed'
      ORDER BY d.created_at DESC LIMIT 5`,
  ).all(tenantId) as TodayDecision[]

  events.sort((a, b) => a.start.localeCompare(b.start))
  return { date, events, tasks, decisions }
}

export function renderToday(snapshot: TodaySnapshot): string {
  const lines = [`Сегодня ${snapshot.date}:`]
  if (snapshot.events.length) {
    lines.push('', 'Встречи:')
    for (const e of snapshot.events) lines.push(`• ${moscowTime(e.start)} ${e.summary}`)
  } else {
    lines.push('', 'Встреч нет.')
  }
  if (snapshot.tasks.length) {
    lines.push('', 'Задачи на сегодня:')
    for (const t of snapshot.tasks) lines.push(`• [${t.status}] ${t.title}`)
  }
  if (snapshot.decisions.length) {
    lines.push('', 'Ждут решения:')
    for (const d of snapshot.decisions) lines.push(`• ${d.action}: ${d.subject}`)
  }
  return lines.join('\n')
}
