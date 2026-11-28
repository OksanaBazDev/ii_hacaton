import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { buildTriageInstructions, ensureTriageTable, overrideDecision } from '../../src/agent/tasks/triage.ts'
import { buildLearningHint, correctionsFor } from '../../src/agent/learning.ts'
import { storeSignal } from '../../src/ingest/signals.ts'
import { loadProfileFromYaml } from '../../src/core/profile.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `override-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
ensureTriageTable(db)
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('develonica','Девелоника')").run()

const signal = storeSignal(db, {
  channel: 'mail', externalId: 'o1', tenantId: 'develonica', author: 'client@example.com',
  subject: 'Запрос КП', body: 'Нужно КП', receivedAt: '2026-11-26T08:00:00Z',
})

db.prepare(
  `INSERT INTO triage_decision(id, signal_id, tenant_id, action, reason, sensitive, source, status, created_at)
   VALUES ('d1', ?, 'develonica', 'в_сводку', 'модель так решила', 0, 'model', 'proposed', ?)`,
).run(signal.id, new Date().toISOString())

test('override меняет действие и записывает правку', () => {
  const res = overrideDecision(db, { decisionId: 'd1', tenantId: 'develonica', newAction: 'делегировать' })
  assert.equal(res.before, 'в_сводку')
  assert.equal(res.after, 'делегировать')
  const decision = db.prepare("SELECT action, status FROM triage_decision WHERE id = 'd1'").get() as { action: string; status: string }
  assert.equal(decision.action, 'делегировать')
  assert.equal(decision.status, 'approved')
  assert.equal(correctionsFor(db, 'develonica', 'triage').length, 1)
})

test('подсказка попадает в промпт триажа', () => {
  const hint = buildLearningHint(db, 'develonica', 'triage')
  assert.match(hint, /делегировать/)
  const profile = loadProfileFromYaml(`
name: Иван
goals:
  - Выполнить план
neverWithoutApproval:
  - деньги
autoAllowed:
  - рассылки
channels:
  approvals: telegram
  reports: telegram
`)
  const prompt = buildTriageInstructions(profile, hint)
  assert.match(prompt, /Руководитель раньше исправлял/)
  assert.match(prompt, /Выполнить план/)
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
