import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import {
  canAutoApply,
  DEFAULT_TRIAGE_AUTONOMY,
  loadTriageAutonomy,
  saveTriageAutonomy,
} from '../../src/core/triage-autonomy.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `triage-autonomy-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)

test('по умолчанию автономность выключена', () => {
  assert.deepEqual(loadTriageAutonomy(db), DEFAULT_TRIAGE_AUTONOMY)
  assert.equal(canAutoApply(DEFAULT_TRIAGE_AUTONOMY, 'авто'), false)
})

test('включение и список действий сохраняются', () => {
  const saved = saveTriageAutonomy(db, { enabled: true, allowed: ['авто', 'игнорировать'] })
  assert.equal(saved.enabled, true)
  assert.deepEqual(saved.allowed, ['авто', 'игнорировать'])
  assert.equal(canAutoApply(saved, 'авто'), true)
  assert.equal(canAutoApply(saved, 'делегировать'), false)
})

test('неизвестные действия отбрасываются', () => {
  const saved = saveTriageAutonomy(db, { allowed: ['авто', 'взрыв' as never] })
  assert.deepEqual(saved.allowed, ['авто'])
})

test('выключение запрещает авто-применение', () => {
  const saved = saveTriageAutonomy(db, { enabled: false })
  assert.equal(canAutoApply(saved, 'авто'), false)
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
