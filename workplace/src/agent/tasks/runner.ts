// FILE: workplace/src/agent/tasks/runner.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Исполнитель агентских задач: очередь, проверка, черновик или авто.
//   SCOPE: выбор задач, запуск, черновик действия, ревью, откладывание, телеметрия.
//   DEPENDS: src/core/task-model.ts, src/core/telemetry.ts, src/agent/run.ts
//   LINKS: docs/spec.md §5.5, docs/implementation-plan.md (A2)
// END_MODULE_CONTRACT

import { createHash } from 'node:crypto'
import type { Db } from '../../db.ts'
import { ensureTaskModel, moveTask, pathTo } from '../../core/task-model.ts'
import { emit } from '../../core/telemetry.ts'
import { z } from 'zod'
import { findContextPages, renderContext } from '../context.ts'

export const AgentDraftSchema = z.object({
  action: z.enum(['create_meeting', 'reminder', 'email', 'note']),
  title: z.string(),
  body: z.string(),
  needsReview: z.boolean().default(true),
})

export type AgentDraft = z.infer<typeof AgentDraftSchema>

export interface AgentTaskRow {
  id: string
  tenant_id: string
  title: string
  description: string | null
  status: string
  executor: string
  priority: string
  due: string | null
}

export interface RunnerOptions {
  runner?: (input: { title: string; description: string }) => Promise<AgentDraft>
  autoApprove?: boolean
  contextProvider?: (query: string) => Promise<string>
}

export interface RunOutcome {
  taskId: string
  state: 'applied' | 'waiting_review' | 'failed' | 'rescheduled'
  draft?: AgentDraft
  error?: string
}

const defaultRunner = async (input: { title: string; description: string }): Promise<AgentDraft> => {
  const { runAgent } = await import('../run.ts')
  const result = await runAgent({
    instructions: 'Ты помощник руководителя. Подготовь черновик действия по задаче. Верни JSON: action (create_meeting|reminder|email|note), title, body, needsReview.',
    input: `Задача: ${input.title}\nДетали: ${input.description}`,
    outputType: AgentDraftSchema,
    maxTurns: 1,
  })
  return (result.output as AgentDraft | undefined) ?? { action: 'note', title: input.title, body: '', needsReview: true }
}

export function ensureAgentRunTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_run (
    id          TEXT PRIMARY KEY,
    task_id     TEXT NOT NULL,
    state       TEXT NOT NULL,
    draft       TEXT,
    error       TEXT,
    started_at  TEXT NOT NULL,
    finished_at TEXT
  )`)
}

export function pickAgentTasks(db: Db, tenantId: string, limit = 10): AgentTaskRow[] {
  ensureTaskModel(db)
  return db.prepare(
    `SELECT id, title, description, status, executor, priority, due FROM task
     WHERE tenant_id = ? AND executor = 'agent' AND status IN ('inbox','todo')
     ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, created_at LIMIT ?`,
  ).all(tenantId, limit) as AgentTaskRow[]
}

function moveThrough(db: Db, taskId: string, target: string): void {
  const row = db.prepare('SELECT status FROM task WHERE id = ?').get(taskId) as { status: string } | undefined
  if (!row) throw new Error(`задача не найдена: ${taskId}`)
  const steps = pathTo(row.status, target)
  if (!steps) throw new Error(`недопустимый переход ${row.status} → ${target}`)
  for (const status of steps) moveTask(db, taskId, status)
}

export async function runAgentTask(db: Db, taskId: string, opts: RunnerOptions = {}): Promise<RunOutcome> {
  ensureTaskModel(db)
  ensureAgentRunTable(db)
  const task = db.prepare('SELECT id, tenant_id, title, description, status, executor, priority, due FROM task WHERE id = ?')
    .get(taskId) as AgentTaskRow | undefined
  if (!task) throw new Error(`задача не найдена: ${taskId}`)
  if (task.executor !== 'agent') throw new Error(`задача ${taskId} не агентская`)

  const runId = `run:${createHash('sha1').update(`${taskId}:${Date.now()}`).digest('hex').slice(0, 16)}`
  const started = new Date().toISOString()
  db.prepare('INSERT INTO agent_run(id, task_id, state, started_at) VALUES (?, ?, ?, ?)')
    .run(runId, taskId, 'running', started)
  db.prepare("UPDATE task SET agent_state = 'running' WHERE id = ?").run(taskId)
  emit(db, { type: 'agent.run_started', entityType: 'task', entityId: taskId, actor: 'agent' })

  try {
    if (!task.title || task.title.trim().length === 0) throw new Error('пустой заголовок задачи')
    const runner = opts.runner ?? defaultRunner
    let context = ''
    try {
      if (opts.contextProvider) {
        context = await opts.contextProvider(task.title)
      } else if (process.env.CONFLUENCE_CONTEXT === '1') {
        const { tenantConfluenceContext } = await import('../context.ts')
        context = await tenantConfluenceContext(db, task.tenant_id, task.title)
      }
    } catch {
      context = ''
    }
    const description = [context, task.description ?? ''].filter(Boolean).join('\n\n')
    const draft = await runner({ title: task.title, description })

    const needsReview = opts.autoApprove ? false : draft.needsReview
    const state: RunOutcome['state'] = needsReview ? 'waiting_review' : 'applied'

    db.prepare('UPDATE agent_run SET state = ?, draft = ?, finished_at = ? WHERE id = ?')
      .run(state, JSON.stringify(draft), new Date().toISOString(), runId)
    db.prepare('UPDATE task SET agent_state = ?, description = COALESCE(?, description) WHERE id = ?')
      .run(state, draft.body || null, taskId)

    if (needsReview) {
      moveThrough(db, taskId, 'review')
    } else {
      moveThrough(db, taskId, 'done')
    }
    emit(db, { type: 'agent.run_finished', entityType: 'task', entityId: taskId, actor: 'agent', payload: { state } })
    return { taskId, state, draft }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    db.prepare('UPDATE agent_run SET state = ?, error = ?, finished_at = ? WHERE id = ?')
      .run('failed', message, new Date().toISOString(), runId)
    db.prepare("UPDATE task SET agent_state = 'failed' WHERE id = ?").run(taskId)
    emit(db, { type: 'agent.run_failed', entityType: 'task', entityId: taskId, actor: 'agent', payload: { error: message } })
    return { taskId, state: 'failed', error: message }
  }
}

export function rescheduleAgentTask(db: Db, taskId: string, nextRunAt: string): void {
  ensureTaskModel(db)
  db.prepare("UPDATE task SET agent_state = 'rescheduled' WHERE id = ?").run(taskId)
  emit(db, { type: 'agent.rescheduled', entityType: 'task', entityId: taskId, actor: 'agent', payload: { nextRunAt } })
}

export function latestRun(db: Db, taskId: string): { state: string; draft: string | null; error: string | null } | undefined {
  ensureAgentRunTable(db)
  return db.prepare('SELECT state, draft, error FROM agent_run WHERE task_id = ? ORDER BY started_at DESC LIMIT 1')
    .get(taskId) as { state: string; draft: string | null; error: string | null } | undefined
}
