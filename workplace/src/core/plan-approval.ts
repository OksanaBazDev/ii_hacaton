import type { Db } from '../db.ts'
import { createEvent as createYandexEvent } from '../connectors/yandex.ts'
import { DION_ROOM_URL, DION_ACCESS_CODE } from './dion.ts'

export interface PlanApplyResult {
  meetingsCreated: number
  meetingsSkipped: number
  tasksCreated: number
  tasksSkipped: number
  protectedCreated: number
  protectedSkipped: number
  errors: string[]
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00+03:00`)
  d.setDate(d.getDate() + days)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(d)
}

function iso(date: string, time: string): string {
  return new Date(`${date}T${time}:00+03:00`).toISOString()
}

function localTime(date: string, minutes: number): string {
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0')
  const mm = String(minutes % 60).padStart(2, '0')
  return iso(date, `${hh}:${mm}`)
}

function overlaps(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return new Date(aStart).getTime() < new Date(bEnd).getTime() && new Date(bStart).getTime() < new Date(aEnd).getTime()
}

function findFreeSlot(db: Db, tenantId: string, date: string, durationMin: number, preferredMinute = 9 * 60): { start: string; end: string } | null {
  const rows = db.prepare(
    'SELECT start_at, end_at FROM calendar_event WHERE tenant_id = ? AND start_at LIKE ?',
  ).all(tenantId, `${date}%`) as { start_at: string; end_at: string }[]
  const candidates: number[] = []
  for (let m = preferredMinute; m + durationMin <= 18 * 60; m += 30) candidates.push(m)
  for (let m = 9 * 60; m < preferredMinute; m += 30) candidates.push(m)
  for (const minutes of candidates) {
    const start = localTime(date, minutes)
    const end = new Date(new Date(start).getTime() + durationMin * 60_000).toISOString()
    if (!rows.some((r) => overlaps(start, end, r.start_at, r.end_at))) return { start, end }
  }
  return null
}

async function createProtected(
  db: Db,
  tenantId: string,
  creator: (input: { summary: string; start: string; end: string; description?: string; location?: string }) => Promise<unknown>,
  input: { id: string; date: string; durationMin: number; title: string; attendee: string; preferredMinute: number },
  result: PlanApplyResult,
): Promise<void> {
  if (db.prepare('SELECT id FROM calendar_event WHERE id = ?').get(input.id)) {
    result.protectedSkipped++
    return
  }
  const slot = findFreeSlot(db, tenantId, input.date, input.durationMin, input.preferredMinute)
  if (!slot) {
    result.protectedSkipped++
    result.errors.push(`нет свободного слота: ${input.title}`)
    return
  }
  let external: { id?: string; uid?: string } | undefined
  try {
    external = await creator({
      summary: input.title,
      start: slot.start,
      end: slot.end,
      description: `Защищённое время руководителя\nПодключиться: ${DION_ROOM_URL}\nКод доступа: ${DION_ACCESS_CODE}`,
      location: DION_ROOM_URL,
    }) as { id?: string; uid?: string }
  } catch (e) {
    result.errors.push(e instanceof Error ? e.message : String(e))
  }
  db.prepare(`INSERT OR IGNORE INTO calendar_event
    (id, tenant_id, uid, summary, start_at, end_at, categories, organizer, attendees, recurring, link, imported_at)
    VALUES (?, ?, ?, ?, ?, ?, 'protected', 'Руководитель', ?, 0, ?, ?)`,
  ).run(input.id, tenantId, external?.uid ?? external?.id ?? input.id, input.title, slot.start, slot.end, input.attendee, DION_ROOM_URL, new Date().toISOString())
  result.protectedCreated++
}

export async function applyDayPlan(
  db: Db,
  date: string,
  tenantId: string,
  creator: (input: { summary: string; start: string; end: string; description?: string; location?: string }) => Promise<unknown> = createYandexEvent,
): Promise<PlanApplyResult> {
  const result: PlanApplyResult = { meetingsCreated: 0, meetingsSkipped: 0, tasksCreated: 0, tasksSkipped: 0, protectedCreated: 0, protectedSkipped: 0, errors: [] }
  const meetings = [
    { key: 'today', title: 'Встреча по вендорам', date, time: '16:00', duration: 30 },
    { key: 'week-1', title: 'Синк по продажам', date: addDays(date, 1), time: '11:00', duration: 30 },
    { key: 'week-2', title: 'Встреча с партнёрами', date: addDays(date, 2), time: '15:00', duration: 30 },
    { key: 'week-3', title: 'Разбор задач команды', date: addDays(date, 3), time: '10:00', duration: 30 },
  ]
  for (const meeting of meetings) {
    const id = `plan:${meeting.key}:${date}`
    const exists = db.prepare('SELECT id FROM calendar_event WHERE id = ?').get(id)
    if (exists) { result.meetingsSkipped++; continue }
    const start = iso(meeting.date, meeting.time)
    const end = new Date(new Date(start).getTime() + meeting.duration * 60_000).toISOString()
    let external: { id?: string; uid?: string } | undefined
    try {
      external = await creator({
        summary: meeting.title,
        start,
        end,
        description: `План руководителя\nПодключиться: ${DION_ROOM_URL}\nКод доступа: ${DION_ACCESS_CODE}`,
        location: DION_ROOM_URL,
      }) as { id?: string; uid?: string }
    } catch (e) {
      result.errors.push(e instanceof Error ? e.message : String(e))
    }
    try {
      db.prepare(`INSERT OR IGNORE INTO calendar_event
        (id, tenant_id, uid, summary, start_at, end_at, categories, organizer, attendees, recurring, link, imported_at)
        VALUES (?, ?, ?, ?, ?, ?, 'plan', 'Руководитель', '', 0, ?, ?)`,
      ).run(id, tenantId, external?.uid ?? external?.id ?? id, meeting.title, start, end, DION_ROOM_URL, new Date().toISOString())
      result.meetingsCreated++
    } catch (e) {
      result.errors.push(e instanceof Error ? e.message : String(e))
    }
  }

  const taskTitle = 'Подготовить материалы к встрече по вендорам'
  const taskExists = db.prepare('SELECT id FROM task WHERE tenant_id = ? AND title = ? AND due = ?').get(tenantId, taskTitle, date)
  if (taskExists) {
    result.tasksSkipped++
  } else {
    const taskId = `task:plan:${date}:${Date.now().toString(36)}`
    db.prepare(`INSERT INTO task(id, tenant_id, title, description, status, priority, assignee_name, due, created_at, updated_at)
      VALUES (?, ?, ?, 'Создано при утверждении плана', 'open', 'normal', 'Ольга Смирнова', ?, ?, ?)`)
      .run(taskId, tenantId, taskTitle, date, new Date().toISOString(), new Date().toISOString())
    result.tasksCreated++
  }

  await createProtected(db, tenantId, creator, {
    id: `plan:strategy:${date}`,
    date,
    durationMin: 60,
    title: 'Стратегия (защищено)',
    attendee: '',
    preferredMinute: 9 * 60,
  }, result)
  await createProtected(db, tenantId, creator, {
    id: `plan:1on1:${date}`,
    date: addDays(date, 1),
    durationMin: 30,
    title: '1:1: Ольга Смирнова (защищено)',
    attendee: 'Ольга Смирнова',
    preferredMinute: 17 * 60,
  }, result)
  return result
}
