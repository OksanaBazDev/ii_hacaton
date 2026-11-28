import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import type { CalendarEvent } from '../../src/ingest/calendar.ts'
import { isIncomingInvite, suggestSlots, scanInvites } from '../../src/core/calendar-invites.ts'
import { calendarMatchForMeeting } from '../../src/attribution.ts'
import { ensureCalendarTable, importCalendarEvents } from '../../src/ingest/calendar-store.ts'

const owner = 'ivan.kotelnikov@develonica.ru'
const now = new Date('2026-12-07T06:00:00.000Z')

function event(partial: Partial<CalendarEvent> & { uid: string; summary: string; start: string; end: string }): CalendarEvent {
  return {
    categories: [],
    attendees: [],
    recurring: false,
    ...partial,
  }
}

test('входящее приглашение определяется по организатору и участнику', () => {
  const invite = event({
    uid: 'e1', summary: 'Созвон по КП', start: '2026-12-08T09:00:00.000Z', end: '2026-12-08T09:30:00.000Z',
    organizer: 'olga@example.com', attendees: [owner],
  })
  assert.equal(isIncomingInvite(invite, owner, now), true)
  assert.equal(isIncomingInvite({ ...invite, organizer: owner }, owner, now), false)
  assert.equal(isIncomingInvite({ ...invite, attendees: [] }, owner, now), false)
  assert.equal(isIncomingInvite({ ...invite, start: '2026-12-01T09:00:00.000Z' }, owner, now), false)
})

test('свободные слоты обходят занятое и защищённое время', () => {
  const events = [
    event({ uid: 'busy', summary: 'Обед', start: '2026-12-07T10:00:00.000Z', end: '2026-12-07T11:00:00.000Z' }),
    event({ uid: 'focus', summary: '1:1 с Оксаной', start: '2026-12-07T11:00:00.000Z', end: '2026-12-07T12:00:00.000Z' }),
  ]
  const slots = suggestSlots(events, now, 2)
  assert.equal(slots.length, 2)
  for (const slot of slots) {
    const start = Date.parse(slot)
    assert.ok(start > now.getTime())
    for (const e of events) assert.ok(start >= Date.parse(e.end) || start + 30 * 60_000 <= Date.parse(e.start))
  }
})

test('скан создаёт сигнал и решение один раз', () => {
  mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
  const dbPath = join(process.cwd(), '.tmp', `invites-${process.pid}.db`)
  if (existsSync(dbPath)) rmSync(dbPath)
  const db = openDb(dbPath)
  db.pragma('foreign_keys = OFF')
  const events = [
    event({
      uid: 'i1', summary: 'Приглашение на созвон', start: '2026-12-08T09:00:00.000Z', end: '2026-12-08T09:30:00.000Z',
      organizer: 'olga@example.com', attendees: [owner],
    }),
  ]
  const first = scanInvites(db, 'develonica', events, owner)
  assert.equal(first.incoming, 1)
  assert.equal(first.signals, 1)
  assert.equal(first.decisions, 1)
  const second = scanInvites(db, 'develonica', events, owner)
  assert.equal(second.signals, 0)
  const decision = db.prepare('SELECT action, reason FROM triage_decision').get() as { action: string; reason: string }
  assert.match(decision.action, /предложить_время|принять/)
  assert.match(decision.reason, /Свободно|Свободного/)
  db.close()
  rmSync(dbPath)
})

test('встреча сопоставляется с календарём по времени и участникам', () => {
  const dbPath = join(process.cwd(), '.tmp', `attrib-cal-${process.pid}.db`)
  if (existsSync(dbPath)) rmSync(dbPath)
  const db = openDb(dbPath)
  db.pragma('foreign_keys = OFF')
  ensureCalendarTable(db)
  importCalendarEvents(db, [
    event({
      uid: 'cal-1', summary: 'Orchestrator sync', start: '2026-12-08T09:00:00.000Z', end: '2026-12-08T09:30:00.000Z',
      attendees: [owner, 'olga@example.com'],
    }),
  ], 'alfa')
  const match = calendarMatchForMeeting(db, '2026-12-08T09:05:00.000Z', [owner], 'orchestrator_workspace')
  assert.ok(match)
  assert.equal(match?.tenantId, 'alfa')
  assert.equal(match?.projectId, 'alfa-orchestrator')
  assert.equal(calendarMatchForMeeting(db, '2026-12-09T09:05:00.000Z', [owner]), null)
  db.close()
  rmSync(dbPath)
})

test('встреча сопоставляется по ссылке на комнату', () => {
  const dbPath = join(process.cwd(), '.tmp', `attrib-link-${process.pid}.db`)
  if (existsSync(dbPath)) rmSync(dbPath)
  const db = openDb(dbPath)
  db.pragma('foreign_keys = OFF')
  ensureCalendarTable(db)
  importCalendarEvents(db, [
    event({
      uid: 'cal-link', summary: 'Orchestrator sync', start: '2026-12-10T09:00:00.000Z', end: '2026-12-10T09:30:00.000Z',
      link: 'https://dion.vc/event/orchestrator-room',
    }),
  ], 'alfa')
  const match = calendarMatchForMeeting(db, null, [], 'orchestrator_workspace', 'https://dion.vc/event/orchestrator-room')
  assert.ok(match)
  assert.equal(match?.tenantId, 'alfa')
  assert.equal(match?.projectId, 'alfa-orchestrator')
  assert.match(match?.reason ?? '', /по ссылке/)
  db.close()
  rmSync(dbPath)
})
