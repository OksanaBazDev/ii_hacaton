import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { addCorrection, buildLearningHint, correctionsFor } from '../../src/agent/learning.ts'
import { audit, auditTrail, requireTenant } from '../../src/core/access.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `learning-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('alfa', 'Альфа')").run()

test('подсказка пуста без правок', () => {
  assert.equal(buildLearningHint(db, 'alfa', 'triage'), '')
})

test('правки сохраняются и попадают в подсказку', () => {
  addCorrection(db, { tenantId: 'alfa', kind: 'triage', before: 'делегировать', after: 'спросить_руководителя', note: 'деньги' })
  addCorrection(db, { tenantId: 'alfa', kind: 'triage', before: 'игнорировать', after: 'в_сводку' })
  const hint = buildLearningHint(db, 'alfa', 'triage')
  assert.match(hint, /спросить_руководителя/)
  assert.match(hint, /в_сводку/)
  assert.equal(correctionsFor(db, 'alfa', 'triage').length, 2)
})

test('дубль правки не плодится', () => {
  addCorrection(db, { tenantId: 'alfa', kind: 'triage', before: 'делегировать', after: 'спросить_руководителя' })
  assert.equal(correctionsFor(db, 'alfa', 'triage').length, 2)
})

test('неизвестный тенант отклоняется', () => {
  assert.throws(() => requireTenant(db, 'nope'), /неизвестный тенант/)
})

test('аудит пишется и читается по тенанту', () => {
  audit(db, { actor: 'ivan', action: 'task.approved', tenantId: 'alfa', entityType: 'task', entityId: 't1' })
  const trail = auditTrail(db, 'alfa')
  assert.ok(trail.some((e) => e.type === 'audit.task.approved'))
  assert.equal(auditTrail(db, 'beta').length, 0)
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
