import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { isDue, nextRun, parseAt, runSchedulerTick, zonedParts } from '../../src/core/scheduler.ts'

const schedule = { at: '08:30', tz: 'Europe/Moscow', days: 'all' } as const
const workdays = { at: '08:30', tz: 'Europe/Moscow', days: 'workdays' } as const

test('parseAt разбирает время', () => {
  assert.equal(parseAt('08:30'), 510)
  assert.throws(() => parseAt('25:00'))
})

test('zonedParts даёт дату и минуты в поясе', () => {
  const parts = zonedParts(new Date('2026-11-26T05:31:00Z'), 'Europe/Moscow')
  assert.equal(parts.date, '2026-11-26')
  assert.equal(parts.minutes, 8 * 60 + 31)
})

test('до времени — не пора, после — пора', () => {
  const before = new Date('2026-11-26T05:00:00Z') // 08:00 МСК, четверг
  const after = new Date('2026-11-26T05:40:00Z') // 08:40 МСК
  assert.equal(isDue(before, schedule, null), false)
  assert.equal(isDue(after, schedule, null), true)
})

test('выходной не срабатывает для workdays', () => {
  const saturday = new Date('2026-11-28T06:00:00Z') // 09:00 МСК, суббота
  assert.equal(isDue(saturday, workdays, null), false)
})

test('повторно в тот же день не срабатывает', () => {
  const after = new Date('2026-11-26T06:00:00Z')
  const lastRun = new Date('2026-11-26T05:31:00Z').toISOString()
  assert.equal(isDue(after, schedule, lastRun), false)
  const yesterday = new Date('2026-11-25T05:31:00Z').toISOString()
  assert.equal(isDue(after, schedule, yesterday), true)
})

test('nextRun переносит на завтра после времени', () => {
  const now = new Date('2026-11-26T06:00:00Z') // 09:00 МСК
  const next = nextRun(now, schedule)
  assert.equal(zonedParts(next, 'Europe/Moscow').date, '2026-11-27')
  assert.equal(zonedParts(next, 'Europe/Moscow').minutes, 510)
})

test('тик запускает job один раз и пишет событие', async () => {
  mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
  const dbPath = join(process.cwd(), '.tmp', `sched-${process.pid}.db`)
  if (existsSync(dbPath)) rmSync(dbPath)
  const db = openDb(dbPath)
  let calls = 0
  const deps = {
    jobs: [{ id: 'morning', schedule, run: async () => { calls++ } }],
    now: () => new Date('2026-11-26T06:00:00Z'),
  }
  const first = await runSchedulerTick(db, deps)
  assert.deepEqual(first.fired, ['morning'])
  const second = await runSchedulerTick(db, deps)
  assert.deepEqual(second.fired, [])
  assert.equal(calls, 1)

  const failing = {
    jobs: [{ id: 'evening', schedule, run: async () => { throw new Error('сеть') } }],
    now: () => new Date('2026-11-26T15:00:00Z'),
  }
  const third = await runSchedulerTick(db, failing)
  assert.deepEqual(third.failed, ['evening'])
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
