import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { createTask } from '../../src/core/task-model.ts'
import { mapJiraStatus, pullJiraStatuses } from '../../src/core/jira-sync.ts'

test('маппинг статусов Jira', () => {
  assert.equal(mapJiraStatus('Open'), 'todo')
  assert.equal(mapJiraStatus('В работе'), 'in_progress')
  assert.equal(mapJiraStatus('В "Закрыт"'), 'done')
  assert.equal(mapJiraStatus('Done'), 'done')
  assert.equal(mapJiraStatus('Странный статус'), null)
})

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `jira-sync-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('develonica','Девелоника')").run()

createTask(db, { id: 't1', tenantId: 'develonica', title: 'Проверить КП', status: 'todo' })
createTask(db, { id: 't2', tenantId: 'develonica', title: 'Проверить договор', status: 'todo' })

db.prepare(
  `INSERT INTO external_link(entity_type, entity_id, system, external_id, url, synced_at)
   VALUES ('task', 't1', 'jira-develonica', 'DVLENGEXL-1', NULL, ?)`,
).run(new Date().toISOString())
db.prepare(
  `INSERT INTO external_link(entity_type, entity_id, system, external_id, url, synced_at)
   VALUES ('task', 't2', 'jira-develonica', 'DVLENGEXL-2', NULL, ?)`,
).run(new Date().toISOString())

test('статус из Jira обновляет задачу', async () => {
  const res = await pullJiraStatuses(db, {
    tenantId: 'develonica',
    fetchIssue: async (key) => ({ status: key === 'DVLENGEXL-1' ? 'В работе' : 'Странный' }),
  })
  assert.equal(res.checked, 2)
  assert.equal(res.updated, 1)
  assert.equal(res.unknown, 1)
  const row = db.prepare('SELECT status FROM task WHERE id = ?').get('t1') as { status: string }
  assert.equal(row.status, 'in_progress')
})

test('ошибка сети не ломает остальные задачи', async () => {
  const res = await pullJiraStatuses(db, {
    tenantId: 'develonica',
    fetchIssue: async () => { throw new Error('сеть недоступна') },
  })
  assert.equal(res.failed, 2)
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
