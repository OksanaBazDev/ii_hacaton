import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { createTaskWithHooks } from '../../src/core/task-create.ts'
import { seedDefaultHooks, loadHooks } from '../../src/core/hooks.ts'
import { countByType, recentEvents } from '../../src/core/telemetry.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `task-create-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('alfa', 'Альфа')").run()
seedDefaultHooks(db)

test('задача на контроль уходит в review и требует подтверждения', () => {
  const res = createTaskWithHooks(db, {
    id: 't-control',
    tenantId: 'alfa',
    title: 'Проверить КП для клиента',
    kind: 'control',
  }, loadHooks(db))
  assert.equal(res.status, 'review')
  assert.equal(res.requireApproval, true)
})

test('обычная задача создаётся в inbox без хуков', () => {
  const res = createTaskWithHooks(db, { id: 't-own', tenantId: 'alfa', title: 'Написать отчёт' }, loadHooks(db))
  assert.equal(res.status, 'inbox')
  assert.equal(res.fired.length, 0)
})

test('события телеметрии записаны', () => {
  const events = recentEvents(db, 10)
  assert.ok(events.some((e) => e.type === 'task.created'))
  assert.ok(events.some((e) => e.type === 'task.hook_applied'))
  const counts = countByType(db)
  assert.ok((counts.find((c) => c.type === 'task.created')?.n ?? 0) >= 2)
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
