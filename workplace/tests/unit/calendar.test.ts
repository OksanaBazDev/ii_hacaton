// FILE: workplace/tests/unit/calendar.test.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Проверяет разбор ICS-фикстуры, развёртывание WEEKLY RRULE, folding/TZID, занятость и пересечения.
//   SCOPE: parseIcs на tests/fixtures/calendar.ics; синтетические RRULE (COUNT/UNTIL/лимит), TZID, folding,
//          DTEND-фолбэк, пропуск битых VEVENT; busyIntervals; overlaps.
//   DEPENDS: node:test, node:assert/strict, node:fs, src/ingest/calendar.ts
//   LINKS: tests/fixtures/calendar.ics, docs/verification-plan.xml
//   ROLE: TEST
//   MAP_MODE: LOCALS
// END_MODULE_CONTRACT

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseIcs, busyIntervals, overlaps } from '../../src/ingest/calendar.ts'
import type { CalendarEvent } from '../../src/ingest/calendar.ts'

const fixture = readFileSync(new URL('../fixtures/calendar.ics', import.meta.url), 'utf8')

// START_BLOCK_TEST_HELPERS
function ics(...components: string[]): string {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//test//EN', ...components, 'END:VCALENDAR'].join(
    '\r\n',
  )
}

function vevent(...lines: string[]): string[] {
  return ['BEGIN:VEVENT', ...lines, 'END:VEVENT']
}

function event(start: string, end: string): CalendarEvent {
  return {
    uid: `test-${start}`,
    summary: 'test',
    start,
    end,
    categories: [],
    attendees: [],
    recurring: false,
  }
}
// END_BLOCK_TEST_HELPERS

test('парсит фикстуру: событий больше 20', () => {
  const events = parseIcs(fixture)
  assert.ok(events.length > 20, `ожидалось больше 20 событий, получено ${events.length}`)
  assert.equal(events.length, 50)
})

test('у первого события есть uid, summary, start, categories и organizer', () => {
  const events = parseIcs(fixture)
  const first = events[0]
  assert.ok(first !== undefined, 'фикстура не дала ни одного события')

  assert.equal(first.uid, 'ev001@company.example')
  assert.equal(first.summary, 'Планёрка направления')
  assert.equal(first.start, '2026-12-07T10:00:00.000Z')
  assert.equal(first.end, '2026-12-07T10:30:00.000Z')
  assert.ok(Array.isArray(first.categories))
  assert.deepEqual(first.categories, ['операционная'])
  assert.equal(first.organizer, 'p01@company.example')
  assert.ok(first.attendees.includes('p02@company.example'))
  assert.equal(first.recurring, false)
})

test('WEEKLY;COUNT=3 при expandFrom/expandTo даёт три вхождения', () => {
  const text = ics(
    ...vevent(
      'UID:weekly-count@test',
      'DTSTART:20261207T100000Z',
      'DTEND:20261207T110000Z',
      'SUMMARY:Еженедельный синк',
      'CATEGORIES:руководство',
      'RRULE:FREQ=WEEKLY;COUNT=3',
    ),
  )
  const expanded = parseIcs(text, {
    expandFrom: new Date('2026-12-01T00:00:00Z'),
    expandTo: new Date('2027-01-15T00:00:00Z'),
  })

  assert.ok(expanded.length > 1, 'повторяющееся событие должно дать больше одного вхождения')
  assert.equal(expanded.length, 3)
  assert.deepEqual(
    expanded.map((item) => item.start),
    ['2026-12-07T10:00:00.000Z', '2026-12-14T10:00:00.000Z', '2026-12-21T10:00:00.000Z'],
  )
  assert.ok(expanded.every((item) => item.recurring))
  assert.equal(new Set(expanded.map((item) => item.uid)).size, 3)
})

test('без окна RRULE-событие возвращается одним вхождением с recurring=true', () => {
  const text = ics(
    ...vevent(
      'UID:weekly-plain@test',
      'DTSTART:20261207T100000Z',
      'DTEND:20261207T110000Z',
      'SUMMARY:Еженедельный синк',
      'RRULE:FREQ=WEEKLY;COUNT=3',
    ),
  )
  const events = parseIcs(text)
  assert.equal(events.length, 1)
  assert.equal(events[0]?.recurring, true)
  assert.equal(events[0]?.start, '2026-12-07T10:00:00.000Z')
})

test('WEEKLY;UNTIL включает последнее вхождение на границе', () => {
  const text = ics(
    ...vevent(
      'UID:weekly-until@test',
      'DTSTART:20261207T100000Z',
      'DTEND:20261207T110000Z',
      'SUMMARY:Синк до конца месяца',
      'RRULE:FREQ=WEEKLY;UNTIL=20261228T100000Z',
    ),
  )
  const expanded = parseIcs(text, {
    expandFrom: new Date('2026-12-01T00:00:00Z'),
    expandTo: new Date('2027-01-20T00:00:00Z'),
  })
  assert.deepEqual(
    expanded.map((item) => item.start),
    [
      '2026-12-07T10:00:00.000Z',
      '2026-12-14T10:00:00.000Z',
      '2026-12-21T10:00:00.000Z',
      '2026-12-28T10:00:00.000Z',
    ],
  )
})

test('WEEKLY;UNTIL с датой без времени включает вхождение этого дня', () => {
  const text = ics(
    ...vevent(
      'UID:weekly-until-date@test',
      'DTSTART:20261207T100000Z',
      'DTEND:20261207T110000Z',
      'SUMMARY:Синк по дату',
      'RRULE:FREQ=WEEKLY;UNTIL=20261228',
    ),
  )
  const expanded = parseIcs(text, {
    expandFrom: new Date('2026-12-01T00:00:00Z'),
    expandTo: new Date('2027-01-20T00:00:00Z'),
  })
  assert.equal(expanded.length, 4)
  assert.equal(expanded[3]?.start, '2026-12-28T10:00:00.000Z')
})

test('WEEKLY без COUNT/UNTIL ограничен 100 вхождениями', () => {
  const text = ics(
    ...vevent(
      'UID:weekly-open@test',
      'DTSTART:20261207T090000Z',
      'DTEND:20261207T093000Z',
      'SUMMARY:Бесконечная серия',
      'RRULE:FREQ=WEEKLY',
    ),
  )
  const expanded = parseIcs(text, {
    expandFrom: new Date('2026-01-01T00:00:00Z'),
    expandTo: new Date('2030-01-01T00:00:00Z'),
  })
  assert.equal(expanded.length, 100)
})

test('TZID и folding: Samara переводится в UTC, продолжение строки склеивается', () => {
  const text = ics(
    'BEGIN:VEVENT',
    'UID:tz-fold@test',
    'DTSTART;TZID="Europe/Samara":20261207T100000',
    'DTEND;TZID="Europe/Samara":20261207T113000',
    'SUMMARY:Встреча с клиентом',
    '  «Ромашка-Ритейл»',
    'CATEGORIES:клиент,финансы\\,важное',
    'ORGANIZER;CN=Ирина:mailto:boss@test',
    'ATTENDEE;CN=Ольга:mailto:olga@test',
    'END:VEVENT',
  )
  const events = parseIcs(text)
  assert.equal(events.length, 1)
  const parsed = events[0]
  assert.ok(parsed !== undefined)
  assert.equal(parsed.start, '2026-12-07T06:00:00.000Z')
  assert.equal(parsed.end, '2026-12-07T07:30:00.000Z')
  assert.equal(parsed.summary, 'Встреча с клиентом «Ромашка-Ритейл»')
  assert.deepEqual(parsed.categories, ['клиент', 'финансы,важное'])
  assert.equal(parsed.organizer, 'boss@test')
  assert.deepEqual(parsed.attendees, ['olga@test'])
  assert.equal(parsed.recurring, false)
})

test('без DTEND событие получает +30 минут', () => {
  const text = ics(
    ...vevent('UID:no-dtend@test', 'DTSTART:20261207T100000Z', 'SUMMARY:Короткая встреча'),
  )
  const events = parseIcs(text)
  assert.equal(events.length, 1)
  assert.equal(events[0]?.start, '2026-12-07T10:00:00.000Z')
  assert.equal(events[0]?.end, '2026-12-07T10:30:00.000Z')
})

test('некорректные события пропускаются, валидное остаётся', () => {
  const text = ics(
    ...vevent('UID:bad-date@test', 'DTSTART:not-a-date', 'SUMMARY:Битая дата'),
    ...vevent('UID:no-dtstart@test', 'SUMMARY:Без начала'),
    ...vevent('UID:bad-order@test', 'DTSTART:20261207T100000Z', 'DTEND:20261207T090000Z', 'SUMMARY:Конец раньше начала'),
    ...vevent('UID:good@test', 'DTSTART:20261207T120000Z', 'DTEND:20261207T123000Z', 'SUMMARY:Валидное'),
  )
  const events = parseIcs(text)
  assert.equal(events.length, 1)
  assert.equal(events[0]?.uid, 'good@test')
})

test('событие без UID получает детерминированный заменитель', () => {
  const text = ics(
    ...vevent('DTSTART:20261207T100000Z', 'DTEND:20261207T103000Z', 'SUMMARY:Без UID'),
  )
  const first = parseIcs(text)[0]
  const second = parseIcs(text)[0]
  assert.equal(typeof first?.uid, 'string')
  assert.ok((first?.uid.length ?? 0) > 0)
  assert.equal(first?.uid, second?.uid)
})

test('busyIntervals обрезает по окну и сливает пересечения', () => {
  const events = [
    event('2026-12-07T10:00:00.000Z', '2026-12-07T10:30:00.000Z'),
    event('2026-12-07T10:15:00.000Z', '2026-12-07T10:45:00.000Z'),
    event('2026-12-07T11:10:00.000Z', '2026-12-07T11:40:00.000Z'),
  ]
  const busy = busyIntervals(
    events,
    new Date('2026-12-07T09:30:00Z'),
    new Date('2026-12-07T11:30:00Z'),
  )
  assert.deepEqual(busy, [
    { start: '2026-12-07T10:00:00.000Z', end: '2026-12-07T10:45:00.000Z' },
    { start: '2026-12-07T11:10:00.000Z', end: '2026-12-07T11:30:00.000Z' },
  ])
})

test('busyIntervals не отдаёт события вне окна и пустое окно', () => {
  const events = [event('2026-12-07T10:00:00.000Z', '2026-12-07T10:30:00.000Z')]
  assert.deepEqual(
    busyIntervals(events, new Date('2026-12-07T12:00:00Z'), new Date('2026-12-07T13:00:00Z')),
    [],
  )
  assert.deepEqual(
    busyIntervals(events, new Date('2026-12-07T13:00:00Z'), new Date('2026-12-07T12:00:00Z')),
    [],
  )
})

test('overlaps: пересечение и отсутствие пересечения', () => {
  assert.equal(
    overlaps(
      { start: '2026-12-07T10:00:00.000Z', end: '2026-12-07T10:30:00.000Z' },
      { start: '2026-12-07T10:15:00.000Z', end: '2026-12-07T10:45:00.000Z' },
    ),
    true,
  )
  assert.equal(
    overlaps({ start: '2026-12-07T09:00:00Z', end: '2026-12-07T09:30:00Z' }, { start: '2026-12-07T11:00:00Z', end: '2026-12-07T11:30:00Z' }),
    false,
  )
  // Касание границами не считается пересечением: интервалы полуоткрытые.
  assert.equal(
    overlaps({ start: '2026-12-07T10:00:00Z', end: '2026-12-07T10:30:00Z' }, { start: '2026-12-07T10:30:00Z', end: '2026-12-07T11:00:00Z' }),
    false,
  )
  assert.equal(overlaps({ start: 'битая', end: 'дата' }, { start: '2026-12-07T10:00:00Z', end: '2026-12-07T11:00:00Z' }), false)
})

// START_CHANGE_SUMMARY
//   LAST_CHANGE: [v1.0.0 - покрыты фикстура (50 событий), WEEKLY COUNT/UNTIL/лимит, TZID+folding,
//                 DTEND-фолбэк, пропуск битых VEVENT, busyIntervals и overlaps.]
// END_CHANGE_SUMMARY
