// FILE: workplace/tests/integration/calendar-store.test.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Проверяет хранение событий календаря в SQLite: идемпотентный импорт, выборку по дню и устойчивость чтения.
//   SCOPE: imported/duplicates при повторе импорта, eventsForDay на UTC-границах суток, порядок по start,
//          повреждённый JSON категорий, детерминированный id и круговой рейс полей события.
//   DEPENDS: node:test, node:assert/strict, node:fs, node:path, src/db.ts, src/ingest/calendar-store.ts,
//            src/ingest/calendar.ts (тип CalendarEvent)
//   LINKS: src/ingest/calendar-store.ts, docs/verification-plan.xml
//   ROLE: TEST
//   MAP_MODE: LOCALS
// END_MODULE_CONTRACT

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import {
  calendarEventId,
  eventsBetween,
  eventsForDay,
  importCalendarEvents,
} from '../../src/ingest/calendar-store.ts'
import type { CalendarEvent } from '../../src/ingest/calendar.ts'

// START_BLOCK_TEST_DB_SETUP
mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `calendar-store-${process.pid}.db`)
for (const suffix of ['', '-wal', '-shm']) {
  if (existsSync(dbPath + suffix)) rmSync(dbPath + suffix)
}
const db = openDb(dbPath)
// END_BLOCK_TEST_DB_SETUP

// START_BLOCK_TEST_HELPERS
function event(
  uid: string,
  start: string,
  end: string,
  extra: Partial<CalendarEvent> = {},
): CalendarEvent {
  return {
    uid,
    summary: `Событие ${uid}`,
    start,
    end,
    categories: [],
    attendees: [],
    recurring: false,
    ...extra,
  }
}

function countRows(tenantId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM calendar_event WHERE tenant_id = ?')
    .get(tenantId) as { n: number }
  return row.n
}
// END_BLOCK_TEST_HELPERS

test('импорт двух событий: imported 2, повтор: imported 0 и duplicates 2', () => {
  // START_BLOCK_TEST_IMPORT_IDEMPOTENT
  const events = [
    event('a@test', '2026-12-07T10:00:00.000Z', '2026-12-07T10:30:00.000Z'),
    event('b@test', '2026-12-07T12:00:00.000Z', '2026-12-07T13:00:00.000Z'),
  ]

  const first = importCalendarEvents(db, events, 'alfa')
  assert.deepEqual(first, { imported: 2, duplicates: 0 })
  assert.equal(countRows('alfa'), 2)

  const second = importCalendarEvents(db, events, 'alfa')
  assert.deepEqual(second, { imported: 0, duplicates: 2 })
  assert.equal(countRows('alfa'), 2, 'повторный импорт не должен создавать дубли')
  // END_BLOCK_TEST_IMPORT_IDEMPOTENT
})

test('id = sha1(tenant|uid|start) и различается между тенантами', () => {
  // START_BLOCK_TEST_ID
  const [stored] = eventsBetween(db, 'alfa', '2026-12-07T00:00:00.000Z', '2026-12-08T00:00:00.000Z')
  assert.ok(stored !== undefined)

  const row = db
    .prepare('SELECT id, imported_at FROM calendar_event WHERE tenant_id = ? AND uid = ?')
    .get('alfa', 'a@test') as { id: string; imported_at: string }
  assert.match(row.id, /^[0-9a-f]{40}$/)
  // Старт в id попадает каноническим: '…T10:00:00Z' и '…T10:00:00.000Z' дают один id.
  assert.equal(row.id, calendarEventId('alfa', 'a@test', '2026-12-07T10:00:00Z'))
  assert.equal(row.id, calendarEventId('alfa', 'a@test', '2026-12-07T10:00:00.000Z'))

  importCalendarEvents(db, [event('a@test', '2026-12-07T10:00:00.000Z', '2026-12-07T10:30:00.000Z')], 'beta')
  const other = db
    .prepare('SELECT id FROM calendar_event WHERE tenant_id = ? AND uid = ?')
    .get('beta', 'a@test') as { id: string }
  assert.notEqual(other.id, row.id, 'id обязан зависеть от тенанта')
  // END_BLOCK_TEST_ID
})

test('eventsForDay возвращает только события нужного дня, границы суток считаются в UTC', () => {
  // START_BLOCK_TEST_DAY_SCOPE
  const tenant = 'gamma'
  importCalendarEvents(
    db,
    [
      event('d1@test', '2026-12-07T09:00:00.000Z', '2026-12-07T09:30:00.000Z'),
      // 23:30Z — это уже 8 декабря в Москве и Самаре, но по UTC-суткам остаётся 7 декабря.
      event('d2@test', '2026-12-07T23:30:00.000Z', '2026-12-07T23:50:00.000Z'),
      event('d3@test', '2026-12-08T09:00:00.000Z', '2026-12-08T09:30:00.000Z'),
    ],
    tenant,
  )

  const seventh = eventsForDay(db, tenant, '2026-12-07')
  assert.deepEqual(seventh.map((item) => item.start), [
    '2026-12-07T09:00:00.000Z',
    '2026-12-07T23:30:00.000Z',
  ])

  const eighth = eventsForDay(db, tenant, '2026-12-08')
  assert.deepEqual(eighth.map((item) => item.uid), ['d3@test'])

  assert.deepEqual(eventsForDay(db, tenant, '2026-12-06'), [])
  assert.deepEqual(eventsForDay(db, tenant, 'не-дата'), [])
  assert.deepEqual(eventsForDay(db, tenant, '2026-02-30'), [], 'невозможная дата не должна давать события')
  // END_BLOCK_TEST_DAY_SCOPE
})

test('события сортируются по start независимо от порядка импорта', () => {
  // START_BLOCK_TEST_SORT
  const tenant = 'delta'
  const late = event('late@test', '2026-12-09T18:00:00.000Z', '2026-12-09T19:00:00.000Z')
  const early = event('early@test', '2026-12-05T08:00:00.000Z', '2026-12-05T08:30:00.000Z')
  const middle = event('middle@test', '2026-12-07T12:00:00.000Z', '2026-12-07T12:30:00.000Z')

  importCalendarEvents(db, [late, early, middle], tenant)

  const sorted = eventsBetween(db, tenant, '2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z')
  assert.deepEqual(sorted.map((item) => item.start), [
    '2026-12-05T08:00:00.000Z',
    '2026-12-07T12:00:00.000Z',
    '2026-12-09T18:00:00.000Z',
  ])
  assert.deepEqual(sorted.map((item) => item.uid), ['early@test', 'middle@test', 'late@test'])
  // END_BLOCK_TEST_SORT
})

test('событие через полночь попадает в оба дня (пересечение с окном суток)', () => {
  // START_BLOCK_TEST_OVER_MIDNIGHT
  const tenant = 'epsilon'
  importCalendarEvents(
    db,
    [event('night@test', '2026-12-07T23:00:00.000Z', '2026-12-08T01:00:00.000Z')],
    tenant,
  )
  assert.deepEqual(eventsForDay(db, tenant, '2026-12-07').map((item) => item.uid), ['night@test'])
  assert.deepEqual(eventsForDay(db, tenant, '2026-12-08').map((item) => item.uid), ['night@test'])
  assert.deepEqual(eventsForDay(db, tenant, '2026-12-09'), [])
  // END_BLOCK_TEST_OVER_MIDNIGHT
})

test('повреждённый JSON категорий не ломает чтение: categories = []', () => {
  // START_BLOCK_TEST_BROKEN_JSON
  const tenant = 'zeta'
  importCalendarEvents(
    db,
    [
      event('c1@test', '2026-12-07T10:00:00.000Z', '2026-12-07T10:30:00.000Z', {
        summary: 'С клиентом',
        categories: ['клиент', 'важное'],
        organizer: 'boss@test',
        attendees: ['olga@test'],
        recurring: true,
      }),
    ],
    tenant,
  )

  // Имитируем запись, сделанную другим путём (или обрезанную миграцией).
  db.prepare('UPDATE calendar_event SET categories = ? WHERE tenant_id = ?').run('{"битый": ', tenant)

  const [stored] = eventsBetween(db, tenant, '2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z')
  assert.ok(stored !== undefined, 'битый JSON не должен выбрасывать событие из выдачи')
  assert.deepEqual(stored.categories, [])
  // Остальные поля читаются как прежде.
  assert.equal(stored.uid, 'c1@test')
  assert.equal(stored.summary, 'С клиентом')
  assert.equal(stored.start, '2026-12-07T10:00:00.000Z')
  assert.equal(stored.end, '2026-12-07T10:30:00.000Z')
  assert.deepEqual(stored.attendees, ['olga@test'])
  assert.equal(stored.organizer, 'boss@test')
  assert.equal(stored.recurring, true)

  // Испорченный не-массив тоже даёт [].
  db.prepare('UPDATE calendar_event SET categories = ? WHERE tenant_id = ?').run('"строка"', tenant)
  assert.deepEqual(eventsForDay(db, tenant, '2026-12-07')[0]?.categories, [])
  // END_BLOCK_TEST_BROKEN_JSON
})

test('событие с неразбираемой датой отбрасывается, а не пишется мусором', () => {
  // START_BLOCK_TEST_SKIP_BAD
  const tenant = 'eta'
  const result = importCalendarEvents(
    db,
    [
      event('bad@test', 'битая дата', '2026-12-07T10:30:00.000Z'),
      event('good@test', '2026-12-07T11:00:00.000Z', '2026-12-07T11:30:00.000Z'),
    ],
    tenant,
  )
  assert.deepEqual(result, { imported: 1, duplicates: 0 })
  assert.equal(countRows(tenant), 1)
  assert.deepEqual(eventsForDay(db, tenant, '2026-12-07').map((item) => item.uid), ['good@test'])
  // END_BLOCK_TEST_SKIP_BAD
})

process.on('exit', () => {
  db.close()
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(dbPath + suffix)) rmSync(dbPath + suffix)
  }
})

// START_CHANGE_SUMMARY
//   LAST_CHANGE: [v1.0.0 - покрыты идемпотентный импорт (imported/duplicates), sha1-id, UTC-границы
//                 суток в eventsForDay, сортировка по start, пересечение через полночь,
//                 повреждённый JSON категорий и отбраковка битых дат.]
// END_CHANGE_SUMMARY
