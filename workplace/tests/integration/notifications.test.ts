import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { isPaused, pauseNotifications, pausedUntil, resumeNotifications } from '../../src/core/notifications.ts'
import { runSchedulerTick } from '../../src/core/scheduler.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `notify-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)

test('пауза ставится и снимается', () => {
  assert.equal(isPaused(db), false)
  pauseNotifications(db, 30)
  assert.equal(isPaused(db), true)
  assert.ok(pausedUntil(db))
  resumeNotifications(db)
  assert.equal(isPaused(db), false)
})

test('на паузе job не выполняется, но помечается пройденным', async () => {
  pauseNotifications(db, 60)
  let calls = 0
  const res = await runSchedulerTick(db, {
    jobs: [{ id: 'morning', schedule: { at: '08:30', tz: 'Europe/Moscow', days: 'all' }, run: async () => { calls++ } }],
    now: () => new Date('2026-11-26T06:00:00Z'),
    paused: () => isPaused(db),
  })
  assert.deepEqual(res.fired, [])
  assert.deepEqual(res.paused, ['morning'])
  assert.equal(calls, 0)
  resumeNotifications(db)
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
