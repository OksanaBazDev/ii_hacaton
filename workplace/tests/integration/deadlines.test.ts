import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { createTask } from '../../src/core/task-model.ts'
import { dueTasks, renderDueMessage } from '../../src/core/deadlines.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `deadlines-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('develonica','Девелоника')").run()

createTask(db, { id: 'd1', tenantId: 'develonica', title: 'Просроченная', due: '2026-11-20', status: 'todo' })
createTask(db, { id: 'd2', tenantId: 'develonica', title: 'Сегодня', due: '2026-11-26', status: 'in_progress' })
createTask(db, { id: 'd3', tenantId: 'develonica', title: 'Будущая', due: '2026-12-01', status: 'todo' })
createTask(db, { id: 'd4', tenantId: 'develonica', title: 'Готовая', due: '2026-11-20', status: 'done' })

test('просрочка и сегодняшние задачи разделяются', () => {
  const result = dueTasks(db, 'develonica', '2026-11-26')
  assert.deepEqual(result.overdue.map((t) => t.title), ['Просроченная'])
  assert.deepEqual(result.today.map((t) => t.title), ['Сегодня'])
  assert.match(renderDueMessage(result), /просрочено/)
  assert.match(renderDueMessage(result), /сегодня/)
})

test('пустой результат даёт пустое сообщение', () => {
  assert.equal(renderDueMessage({ overdue: [], today: [] }), '')
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
