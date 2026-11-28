import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { addConnector, pushTaskVia, connectorStatus } from '../../src/connectors.ts'
import { createTask } from '../../src/core/task-model.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `jira-vpn-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('alfa', 'Альфа')").run()

test('без projectKey коннектор не готов', () => {
  addConnector(db, { id: 'jira-bad', type: 'jira-vpn', title: 'Jira', config: {} })
  const status = connectorStatus(db).find((c) => c.id === 'jira-bad')
  assert.equal(status?.ready, false)
  assert.match(status?.problem ?? '', /projectKey/)
})

test('dry-run не создаёт задачу в Jira и возвращает preview', async () => {
  addConnector(db, { id: 'jira-vpn', type: 'jira-vpn', title: 'Jira', config: { projectKey: 'TEST', allowWrite: false } })
  createTask(db, { id: 't1', tenantId: 'alfa', title: 'Проверить КП', description: 'детали' })
  const res = await pushTaskVia(db, 't1', 'jira-vpn')
  assert.equal(res.connector, 'jira-vpn')
  assert.match(res.externalId, /^preview:/)
  assert.equal(res.url, null)
})

test('коннектор Девелоники тоже по умолчанию dry-run', async () => {
  addConnector(db, { id: 'jira-dev', type: 'jira-develonica', title: 'Jira Dev', config: { projectKey: 'KASDEV' } })
  const status = connectorStatus(db).find((c) => c.id === 'jira-dev')
  assert.equal(status?.ready, true)
  const res = await pushTaskVia(db, 't1', 'jira-dev')
  assert.match(res.externalId, /^preview:/)
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
