import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { ensureProtocolTable } from '../../src/agent/tasks/protocol.ts'
import { applyProtocol } from '../../src/tasks/from-protocol.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `protocol-apply-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('alfa', 'Альфа')").run()
ensureProtocolTable(db)

const payload = {
  summary: 'Обсудили запуск и сроки.',
  decisions: [{ text: 'Запуск 25 декабря', quote: 'запуск будет 25 декабря' }],
  tasks: [
    { title: 'Подготовить КП', assignee: 'Ольга', due: '2026-12-20', quote: 'подготовь КП к двадцатому' },
    { title: 'Проверить договор', assignee: null, due: null, quote: 'договор надо проверить' },
  ],
  obligations: [{ text: 'Ольга пришлёт КП', quote: 'я пришлю КП' }],
  meetings: [{ title: 'Созвон по КП', when: '2026-12-01T15:00:00', participants: ['Ольга'], quote: 'созвонимся первого декабря' }],
  questions: [],
}

db.prepare(
  `INSERT INTO protocol(id, meeting_id, tenant_id, summary, payload, status, created_at)
   VALUES ('p1', 'm1', 'alfa', ?, ?, 'proposed', ?)`,
).run(payload.summary, JSON.stringify(payload), new Date().toISOString())

const createdEvents: { subject: string; start: string; end: string }[] = []
const createEvent = async (event: { subject: string; start: string; end: string; body: string }) => {
  createdEvents.push({ subject: event.subject, start: event.start, end: event.end })
}

test('протокол создаёт задачи и черновик письма', async () => {
  const res = await applyProtocol(db, 'p1', 'alfa', { createEvent })
  assert.equal(res.tasksCreated, 2)
  assert.equal(res.tasksSkipped, 0)
  assert.equal(res.eventsCreated, 1)
  assert.equal(createdEvents[0].subject, 'Созвон по КП')
  assert.equal(createdEvents[0].start, '2026-12-01T15:00')
  assert.equal(createdEvents[0].end, '2026-12-01T15:30')
  const tasks = db.prepare('SELECT title, assignee_name, due FROM task ORDER BY source_index').all() as {
    title: string; assignee_name: string | null; due: string | null
  }[]
  assert.equal(tasks.length, 2)
  assert.equal(tasks[0].assignee_name, 'Ольга')
  assert.equal(tasks[1].due, null)
  const outbox = db.prepare('SELECT body FROM outbox').get() as { body: string }
  assert.match(outbox.body, /Решения:/)
  assert.match(outbox.body, /Подготовить КП/)
})

test('повторное применение не создаёт дублей', async () => {
  const res = await applyProtocol(db, 'p1', 'alfa', { createEvent })
  assert.equal(res.tasksCreated, 0)
  assert.equal(res.tasksSkipped, 2)
  assert.equal(res.eventsCreated, 0)
  assert.equal(createdEvents.length, 1)
  const count = db.prepare('SELECT COUNT(1) AS n FROM task').get() as { n: number }
  assert.equal(count.n, 2)
})

test('статус протокола становится approved', () => {
  const row = db.prepare("SELECT status FROM protocol WHERE id = 'p1'").get() as { status: string }
  assert.equal(row.status, 'approved')
})

test('после утверждения протокол уходит в Outlook, если задан отправитель', async () => {
  const sent: { to: string; subject: string; body: string }[] = []
  const sendMail = async (mail: { to: string; subject: string; body: string }) => { sent.push(mail) }
  const payload2 = { ...payload, summary: 'Второй протокол про письмо.' }
  db.prepare(
    `INSERT INTO protocol(id, meeting_id, tenant_id, summary, payload, status, created_at)
     VALUES ('p2', 'm2', 'alfa', ?, ?, 'proposed', ?)`,
  ).run(payload2.summary, JSON.stringify(payload2), new Date().toISOString())
  const res = await applyProtocol(db, 'p2', 'alfa', { createEvent, sendMail })
  assert.equal(res.mailed, true)
  assert.equal(sent.length, 1)
  assert.match(sent[0].subject, /Протокол встречи/)
  assert.match(sent[0].body, /Второй протокол/)
  const row = db.prepare("SELECT status FROM outbox WHERE id = ?").get(res.outboxId) as { status: string }
  assert.equal(row.status, 'sent')
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})


