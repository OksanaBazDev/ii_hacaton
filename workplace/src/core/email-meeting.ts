import type { Db } from '../db.ts'
import { demoToday } from './demo-date.ts'
import { DION_ROOM_URL } from './dion.ts'

export interface MailMeeting {
  title: string
  start: string
  end: string
}

const MEETING_WORD = /(встреч|план[её]рк|созвон|совещ|митинг|звонок|календар)/iu
const TIME = /(?:^|\s|в\s)(\d{1,2}):(\d{2})(?:\s|$|[.,;])/u
const DATE = /(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?/u
const RELATIVE = /(сегодня|завтра|послезавтра)/iu
const DURATION = /(\d{1,3})\s*(минут|мин|час)/iu

export function parseMeetingFromEmail(text: string, receivedAt: string | null): { start: string; end: string } | null {
  if (!MEETING_WORD.test(text)) return null
  const time = TIME.exec(text)
  if (!time) return null
  const hh = Number(time[1])
  const mm = Number(time[2])
  if (hh > 23 || mm > 59) return null

  let date = demoToday()
  const absolute = DATE.exec(text)
  const relative = RELATIVE.exec(text)
  if (absolute) {
    const day = Number(absolute[1])
    const month = Number(absolute[2])
    let year = absolute[3] ? Number(absolute[3]) : Number(date.slice(0, 4))
    if (year < 100) year += 2000
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    }
  } else if (relative) {
    const base = new Date(`${date}T12:00:00+03:00`)
    const offset = relative[1].toLowerCase() === 'завтра' ? 1 : relative[1].toLowerCase() === 'послезавтра' ? 2 : 0
    base.setDate(base.getDate() + offset)
    date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(base)
  } else if (receivedAt) {
    const d = new Date(receivedAt)
    if (!Number.isNaN(d.getTime())) date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(d)
  }

  const startMs = new Date(`${date}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+03:00`).getTime()
  if (!Number.isFinite(startMs)) return null
  let minutes = 30
  const duration = DURATION.exec(text)
  if (duration) minutes = duration[2].toLowerCase().startsWith('час') ? Number(duration[1]) * 60 : Number(duration[1])
  return { start: new Date(startMs).toISOString(), end: new Date(startMs + minutes * 60_000).toISOString() }
}

/** Create a calendar event from an explicitly worded email with date/time. */
export function createMeetingFromEmail(db: Db, decisionId: string, tenantId: string): MailMeeting | null {
  const row = db.prepare(
    `SELECT d.action, s.subject, s.body, s.author, s.received_at
       FROM triage_decision d JOIN source_signal s ON s.id = d.signal_id
      WHERE d.id = ? AND d.tenant_id = ?`,
  ).get(decisionId, tenantId) as
    | { action: string; subject: string; body: string | null; author: string | null; received_at: string | null }
    | undefined
  if (!row) return null
  const text = `${row.subject}\n${row.body ?? ''}`
  const when = parseMeetingFromEmail(text, row.received_at)
  if (!when) return null
  const id = `mail-meeting:${decisionId}`
  const exists = db.prepare('SELECT id FROM calendar_event WHERE id = ?').get(id)
  if (exists) return null
  const summary = String(row.subject ?? '').replace(/^\s*(re|fw|fwd|ответ|пересл)\s*:\s*/i, '').trim().slice(0, 180) || 'Встреча из письма'
  db.prepare(`INSERT OR IGNORE INTO calendar_event
    (id, tenant_id, uid, summary, start_at, end_at, categories, organizer, attendees, recurring, link, imported_at)
    VALUES (?, ?, ?, ?, ?, ?, 'mail', ?, '', 0, ?, ?)`,
  ).run(id, tenantId, id, summary, when.start, when.end, row.author ?? null, DION_ROOM_URL, new Date().toISOString())
  return { title: summary, start: when.start, end: when.end }
}
