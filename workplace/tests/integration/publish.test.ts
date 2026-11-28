import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { IMPLS } from '../../src/connectors.ts'
import { createTask } from '../../src/core/task-model.ts'
import { publishTask } from '../../src/core/publish.ts'
import { recentEvents } from '../../src/core/telemetry.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `publish-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('alfa', 'Альфа')").run()

let calls = 0
IMPLS['test-flaky'] = {
  type: 'test-flaky',
  title: 'Тестовый коннектор',
  capabilities: ['task.push'],
  validate: () => null,
  push: async (task) => {
    calls++
    if (calls === 1) throw new Error('сеть недоступна')
    return { externalId: `ext-${task.id}`, url: null }
  },
}

IMPLS['test-dead'] = {
  type: 'test-dead',
  title: 'Мёртвый коннектор',
  capabilities: ['task.push'],
  validate: () => null,
  push: async () => {
    throw new Error('всегда падает')
  },
}

function addConnectorRow(id: string, type: string): void {
  db.prepare(
    "INSERT INTO connector(id, type, title, config, enabled, created_at) VALUES (?, ?, ?, '{}', 1, ?)",
  ).run(id, type, type, new Date().toISOString())
}

createTask(db, { id: 't1', tenantId: 'alfa', title: 'Отправить КП' })
addConnectorRow('c-flaky', 'test-flaky')
addConnectorRow('c-dead', 'test-dead')

test('успех после повтора', async () => {
  const res = await publishTask(db, 't1', 'c-flaky', { retries: 1, sleep: async () => {} })
  assert.equal(res.ok, true)
  assert.equal(res.attempts, 2)
  assert.equal(res.result?.externalId, 'ext-t1')
  assert.ok(recentEvents(db, 20).some((e) => e.type === 'publish.ok'))
})

test('после исчерпания попыток фиксируется ошибка', async () => {
  const res = await publishTask(db, 't1', 'c-dead', { retries: 1, sleep: async () => {} })
  assert.equal(res.ok, false)
  assert.equal(res.attempts, 2)
  assert.match(res.error ?? '', /всегда падает/)
  const events = recentEvents(db, 50)
  assert.ok(events.some((e) => e.type === 'publish.failed'))
})

process.on('exit', () => {
  delete IMPLS['test-flaky']
  delete IMPLS['test-dead']
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
