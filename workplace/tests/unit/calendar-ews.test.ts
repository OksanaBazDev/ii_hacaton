import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isPlaceholder, toCalendarEvent, type RawCalendarRow } from '../../src/connectors/calendar-ews.ts'

const base: RawCalendarRow = {
  uid: 'u1',
  summary: 'Планёрка',
  start: '2026-11-26T07:00:00+00:00',
  end: '2026-11-26T07:30:00+00:00',
  categories: ['операционная'],
  organizer: 'ivan@example.com',
  attendees: [],
  recurring: false,
  location: null,
}

test('заглушка синхронизации остаётся, но помечается', () => {
  assert.equal(isPlaceholder({ summary: 'Встреча', categories: ['TR_SYNC'] }), true)
  const event = toCalendarEvent({ ...base, categories: ['TR_SYNC'] })
  assert.ok(event)
  assert.equal(event?.placeholder, true)
})

test('заглушка по префиксу темы тоже остаётся', () => {
  assert.equal(isPlaceholder({ summary: '[TR] Work', categories: [] }), true)
  const event = toCalendarEvent({ ...base, summary: '[TR] Work' })
  assert.ok(event)
  assert.equal(event?.placeholder, true)
})

test('обычное событие превращается в CalendarEvent', () => {
  const event = toCalendarEvent(base)
  assert.ok(event)
  assert.equal(event?.summary, 'Планёрка')
  assert.equal(event?.categories[0], 'операционная')
  assert.equal(event?.recurring, false)
})

test('событие без времени отбрасывается', () => {
  assert.equal(toCalendarEvent({ ...base, start: null }), null)
})
