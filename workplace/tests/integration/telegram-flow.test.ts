import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { handleUpdate } from '../../src/api/telegram.ts'
import { storeSignal } from '../../src/ingest/signals.ts'
import { ensureTriageTable } from '../../src/agent/tasks/triage.ts'
import { ensureProtocolTable } from '../../src/agent/tasks/protocol.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `tg-flow-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
ensureTriageTable(db)
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('alfa', 'Альфа')").run()

const signal = storeSignal(db, {
  channel: 'mail', externalId: 'flow-1', tenantId: 'alfa', author: 'client@example.com',
  subject: 'Запрос КП на 50 лицензий', body: 'Просим КП', receivedAt: '2026-12-07T08:00:00Z',
})

db.prepare(
  `INSERT INTO triage_decision(id, signal_id, tenant_id, action, assignee, reason, sensitive, rule_id, source, status, created_at)
   VALUES ('d1', ?, 'alfa', 'делегировать', 'Ольга', 'запрос КП', 0, NULL, 'model', 'proposed', ?)`,
).run(signal.id, new Date().toISOString())

const calls: string[] = []
const fake = {
  async sendMessage() { calls.push('sendMessage'); return { message_id: 1 } },
  async editMessageText() { calls.push('editMessageText'); return true },
  async answerCallbackQuery() { calls.push('answerCallbackQuery'); return true },
  async getUpdates() { return [] },
  async getMe() { return { id: 1 } },
} as never

test('approve создаёт задачу и меняет статус', async () => {
  await handleUpdate(db, fake, {
    update_id: 1,
    callback_query: { id: 'cb1', data: 'approve:d1', message: { message_id: 5, chat: { id: 42 } } },
  } as never, { tenantId: 'alfa', chatId: 42 })

  const row = db.prepare("SELECT status FROM triage_decision WHERE id = 'd1'").get() as { status: string }
  assert.equal(row.status, 'approved')
  const tasks = db.prepare("SELECT title FROM task WHERE tenant_id = 'alfa'").all() as { title: string }[]
  assert.equal(tasks.length, 1)
  assert.match(tasks[0].title, /КП/)
  assert.ok(calls.includes('answerCallbackQuery'))
})

test('повторный клик по тому же решению не создаёт вторую задачу', async () => {
  await handleUpdate(db, fake, {
    update_id: 2,
    callback_query: { id: 'cb2', data: 'approve:d1', message: { message_id: 5, chat: { id: 42 } } },
  } as never, { tenantId: 'alfa', chatId: 42 })
  const tasks = db.prepare("SELECT id FROM task WHERE tenant_id = 'alfa'").all()
  assert.equal(tasks.length, 1)
})

test('/digest отправляет сообщение', async () => {
  await handleUpdate(db, fake, {
    update_id: 3,
    message: { message_id: 7, chat: { id: 42 }, text: '/digest' },
  } as never, { tenantId: 'alfa', chatId: 42 })
  assert.ok(calls.filter((c) => c === 'sendMessage').length >= 1)
})

test('кнопка протокола создаёт задачи', async () => {
  ensureProtocolTable(db)
  const payload = {
    summary: 'Коротко',
    decisions: [],
    tasks: [{ title: 'Сделать КП', assignee: 'Ольга', quote: 'сделай кп' }],
    obligations: [],
    questions: [],
  }
  db.prepare(
    `INSERT INTO protocol(id, meeting_id, tenant_id, summary, payload, status, created_at)
     VALUES ('p1', 'm1', 'alfa', 'Коротко', ?, 'proposed', ?)`,
  ).run(JSON.stringify(payload), new Date().toISOString())

  await handleUpdate(db, fake, {
    update_id: 4,
    callback_query: { id: 'cb3', data: 'protocol:p1', message: { message_id: 8, chat: { id: 42 } } },
  } as never, { tenantId: 'alfa', chatId: 42 })

  const tasks = db.prepare("SELECT title FROM task WHERE source_protocol_id = 'p1'").all() as { title: string }[]
  assert.equal(tasks.length, 1)
  assert.match(tasks[0].title, /КП/)
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})

