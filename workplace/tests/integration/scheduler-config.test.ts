import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { DEFAULT_SCHEDULER_CONFIG, loadSchedulerConfig, saveSchedulerConfig } from '../../src/core/scheduler-config.ts'
import { isDue } from '../../src/core/scheduler.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `scheduler-config-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)

test('по умолчанию расписание стандартное', () => {
  assert.deepEqual(loadSchedulerConfig(db), DEFAULT_SCHEDULER_CONFIG)
})

test('сохранение времени и дней недели', () => {
  const saved = saveSchedulerConfig(db, { morning: '08:45', workdays: [1, 3, 5] })
  assert.equal(saved.morning, '08:45')
  assert.deepEqual(saved.workdays, [1, 3, 5])
  assert.equal(loadSchedulerConfig(db).morning, '08:45')
})

test('неверное время игнорируется', () => {
  const saved = saveSchedulerConfig(db, { morning: '25:99' })
  assert.equal(saved.morning, '08:45')
})

test('isDue учитывает выбранные дни недели', () => {
  // 2026-11-26 — четверг (4), в [1,3,5] его нет
  const thursday = new Date('2026-11-26T06:00:00Z')
  const schedule = { at: '09:00', tz: 'Europe/Moscow', days: 'workdays' as const, weekdays: [1, 3, 5] }
  assert.equal(isDue(thursday, schedule, null), false)
  const friday = new Date('2026-11-27T06:00:00Z')
  assert.equal(isDue(friday, schedule, null), true)
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
