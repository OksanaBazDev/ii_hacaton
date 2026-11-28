import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { ensureTaskModel } from '../../src/core/task-model.ts'
import { getTaskPlan, saveTaskPlanEdits, delegateTask } from '../../src/agent/tasks/plan.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `plan-learning-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
db.pragma('foreign_keys = OFF')
ensureTaskModel(db)
const now = new Date().toISOString()
db.prepare(
  `INSERT INTO task(id, tenant_id, title, status, kind, executor, priority, created_at, updated_at)
   VALUES ('t1','develonica','Проверить договор','todo','own','human','normal',?,?)`,
).run(now, now)
db.exec(`CREATE TABLE IF NOT EXISTS task_plan (
  task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
)`)
db.prepare('INSERT INTO task_plan(task_id, tenant_id, payload, created_at, updated_at) VALUES (?,?,?,?,?)').run(
  't1', 'develonica',
  JSON.stringify({ summary: 'План', steps: [{ title: 'Шаг 1' }], risks: [], delegateTo: 'Ольга', delegateExecutor: 'human', due: null }),
  now, now,
)

test('правка плана запоминается', () => {
  const updated = saveTaskPlanEdits(db, 'develonica', 't1', { steps: ['Уточнить договор', 'Проверить риски'] })
  assert.equal(updated.steps.length, 2)
  const corr = db.prepare("SELECT before, after FROM correction WHERE kind = 'plan'").get() as { before: string; after: string }
  assert.match(corr.before, /Шаг 1/)
  assert.match(corr.after, /Уточнить договор/)
  assert.equal(getTaskPlan(db, 'develonica', 't1')?.steps.length, 2)
})

test('смена исполнителя запоминается как правка делегирования', () => {
  delegateTask(db, 'develonica', 't1', { assigneeName: 'Сергей', executor: 'human' })
  const corr = db.prepare("SELECT before, after FROM correction WHERE kind = 'delegation'").get() as { before: string; after: string }
  assert.equal(corr.before, 'Ольга')
  assert.equal(corr.after, 'Сергей')
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
