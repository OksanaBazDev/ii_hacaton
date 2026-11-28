import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { createTask } from '../../src/core/task-model.ts'
import { ensureAgentRunTable, latestRun, pickAgentTasks, rescheduleAgentTask, runAgentTask } from '../../src/agent/tasks/runner.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `agent-run-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('alfa', 'Альфа')").run()
ensureAgentRunTable(db)

createTask(db, { id: 'a1', tenantId: 'alfa', title: 'Создать встречу с Ольгой', executor: 'agent', status: 'todo' })
createTask(db, { id: 'a2', tenantId: 'alfa', title: 'Напомнить про отчёт', executor: 'agent', status: 'todo' })
createTask(db, { id: 'h1', tenantId: 'alfa', title: 'Человеческая задача', executor: 'human', status: 'todo' })

const draftRunner = async () => ({ action: 'create_meeting' as const, title: 'Встреча', body: 'черновик', needsReview: true })
const autoRunner = async () => ({ action: 'reminder' as const, title: 'Напоминание', body: 'текст', needsReview: false })

test('очередь берёт только агентские задачи', () => {
  const tasks = pickAgentTasks(db, 'alfa')
  assert.deepEqual(tasks.map((t) => t.id).sort(), ['a1', 'a2'])
})

test('черновик уходит на ревью', async () => {
  const res = await runAgentTask(db, 'a1', { runner: draftRunner })
  assert.equal(res.state, 'waiting_review')
  const row = db.prepare('SELECT status FROM task WHERE id = ?').get('a1') as { status: string }
  assert.equal(row.status, 'review')
  assert.equal(latestRun(db, 'a1')?.state, 'waiting_review')
})

test('авто-режим закрывает задачу', async () => {
  const res = await runAgentTask(db, 'a2', { runner: autoRunner, autoApprove: true })
  assert.equal(res.state, 'applied')
  const row = db.prepare('SELECT status FROM task WHERE id = ?').get('a2') as { status: string }
  assert.equal(row.status, 'done')
})

test('падение исполнителя не двигает статус и пишет ошибку', async () => {
  createTask(db, { id: 'a3', tenantId: 'alfa', title: '', executor: 'agent', status: 'todo' })
  const res = await runAgentTask(db, 'a3', { runner: draftRunner })
  assert.equal(res.state, 'failed')
  const row = db.prepare('SELECT status, agent_state FROM task WHERE id = ?').get('a3') as { status: string; agent_state: string }
  assert.equal(row.status, 'todo')
  assert.equal(row.agent_state, 'failed')
})

test('нельзя запустить человеческую задачу', async () => {
  await assert.rejects(() => runAgentTask(db, 'h1', { runner: draftRunner }), /не агентская/)
})

test('откладывание фиксируется', () => {
  rescheduleAgentTask(db, 'a1', '2026-12-01T09:00:00Z')
  const row = db.prepare('SELECT agent_state FROM task WHERE id = ?').get('a1') as { agent_state: string }
  assert.equal(row.agent_state, 'rescheduled')
})

test('контекст Confluence попадает в черновик', async () => {
  createTask(db, { id: 'a4', tenantId: 'alfa', title: 'Подготовить КП', executor: 'agent', status: 'todo' })
  let seen = ''
  const res = await runAgentTask(db, 'a4', {
    contextProvider: async () => 'КОНТЕКСТ: регламент КП',
    runner: async (input) => {
      seen = input.description
      return { action: 'note' as const, title: input.title, body: 'ок', needsReview: false }
    },
    autoApprove: true,
  })
  assert.equal(res.state, 'applied')
  assert.match(seen, /КОНТЕКСТ: регламент КП/)
})

test('задача из inbox доходит до review без ошибки перехода', async () => {
  createTask(db, { id: 'a5', tenantId: 'alfa', title: 'inbox agent task', executor: 'agent', status: 'inbox' })
  const res = await runAgentTask(db, 'a5', { runner: draftRunner })
  assert.equal(res.state, 'waiting_review')
  const row = db.prepare('SELECT status FROM task WHERE id = ?').get('a5') as { status: string }
  assert.equal(row.status, 'review')
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
