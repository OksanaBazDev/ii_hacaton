// FILE: workplace/src/agent/tasks/plan.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: План решения человеческой задачи: контекст, шаги, риски, кому делегировать.
//   SCOPE: сбор контекста из базы знаний и протоколов, LLM-план, сохранение, делегирование.
//   DEPENDS: src/agent/run.ts, src/search.ts, src/agent/context.ts, src/db.ts
//   LINKS: docs/scenarios.md (человеческая задача), src/server.ts
// END_MODULE_CONTRACT

import { z } from 'zod'
import type { Db } from '../../db.ts'
import { runAgent } from '../run.ts'
import { searchSegments } from '../../search.ts'
import { tenantConfluenceContext } from '../context.ts'
import { addCorrection, buildLearningHint, buildInstructionsHint } from '../learning.ts'

export const TaskPlanSchema = z.object({
  summary: z.string(),
  steps: z.array(z.object({ title: z.string(), detail: z.string().optional() })).min(1),
  risks: z.array(z.string()).default([]),
  delegateTo: z.string().nullable().optional(),
  delegateExecutor: z.enum(['human', 'agent']).default('human'),
  due: z.string().nullable().optional(),
})

export type TaskPlan = z.infer<typeof TaskPlanSchema>

export interface StoredPlan extends TaskPlan {
  taskId: string
  updatedAt: string
}

function ensurePlanTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS task_plan (
    task_id    TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    payload    TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)
}

export function getTaskPlan(db: Db, tenantId: string, taskId: string): StoredPlan | null {
  ensurePlanTable(db)
  const row = db.prepare('SELECT payload, updated_at FROM task_plan WHERE task_id = ? AND tenant_id = ?').get(taskId, tenantId) as
    | { payload: string; updated_at: string }
    | undefined
  if (!row) return null
  try {
    return { ...(JSON.parse(row.payload) as TaskPlan), taskId, updatedAt: row.updated_at }
  } catch {
    return null
  }
}

function fallbackPlan(title: string): TaskPlan {
  return {
    summary: 'План по умолчанию: уточнить результат, разбить на шаги, назначить исполнителя и срок.',
    steps: [
      { title: 'Уточнить результат', detail: `Что должно быть готово по задаче «${title}»` },
      { title: 'Разбить на подшаги', detail: 'Выделить 2–4 проверяемых шага' },
      { title: 'Назначить исполнителя', detail: 'Человек или агент, с критерием готовности' },
      { title: 'Зафиксировать срок', detail: 'Дата и напоминание' },
    ],
    risks: ['нет контекста в базе знаний'],
    delegateTo: null,
    delegateExecutor: 'human',
    due: null,
  }
}

export async function buildTaskPlan(db: Db, tenantId: string, taskId: string): Promise<StoredPlan> {
  ensurePlanTable(db)
  const task = db.prepare(
    'SELECT id, title, description, kind, executor, assignee_name, due, priority FROM task WHERE id = ? AND tenant_id = ?',
  ).get(taskId, tenantId) as
    | { id: string; title: string; description: string | null; kind: string; executor: string; assignee_name: string | null; due: string | null; priority: string }
    | undefined
  if (!task) throw new Error('задача не найдена')

  let kb = ''
  try {
    const hits = await searchSegments(db, task.title, { tenantId, limit: 4 })
    kb = hits.map((h) => `- ${h.meetingTitle ?? 'встреча'}: ${h.text.slice(0, 240)}`).join('\n')
  } catch {
    kb = ''
  }
  const protocols = db.prepare(
    'SELECT summary FROM protocol WHERE tenant_id = ? AND (summary LIKE ? OR payload LIKE ?) ORDER BY created_at DESC LIMIT 3',
  ).all(tenantId, `%${task.title}%`, `%${task.title}%`) as { summary: string }[]
  let confluence = ''
  try {
    confluence = await tenantConfluenceContext(db, tenantId, task.title, 2)
  } catch {
    confluence = ''
  }

  const input = [
    `Задача: ${task.title}`,
    task.description ? `Описание: ${task.description}` : '',
    `Вид: ${task.kind}, исполнитель: ${task.executor}, срок: ${task.due ?? '—'}, приоритет: ${task.priority}`,
    kb ? `Контекст из базы знаний:\n${kb}` : '',
    protocols.length ? `Протоколы:\n${protocols.map((p) => `- ${p.summary}`).join('\n')}` : '',
    confluence,
  ].filter(Boolean).join('\n\n')
  const hint = [buildLearningHint(db, tenantId, 'plan'), buildLearningHint(db, tenantId, 'delegation'), buildInstructionsHint(db, tenantId)]
    .filter(Boolean)
    .join('\n\n')

  let plan: TaskPlan
  try {
    const result = await runAgent({
      instructions:
        'Ты помощник руководителя. Составь короткий план выполнения задачи: 3–5 шагов, риски, кому делегировать (человек или агент) и срок. Только по делу, по-русски.' +
        (hint ? `\n\n${hint}` : ''),
      input,
      outputType: TaskPlanSchema,
      maxTurns: 1,
    })
    plan = (result.output as TaskPlan | undefined) ?? fallbackPlan(task.title)
  } catch {
    plan = fallbackPlan(task.title)
  }

  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO task_plan(task_id, tenant_id, payload, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(task_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
  ).run(taskId, tenantId, JSON.stringify(plan), now, now)
  return { ...plan, taskId, updatedAt: now }
}

export function saveTaskPlanEdits(
  db: Db,
  tenantId: string,
  taskId: string,
  input: { summary?: string; steps?: string[] },
): StoredPlan {
  const current = getTaskPlan(db, tenantId, taskId)
  if (!current) throw new Error('плана ещё нет')
  const before = current.steps.map((s) => s.title).join('; ')
  const steps = (input.steps ?? []).map((title) => ({ title: title.trim() })).filter((s) => s.title.length > 0)
  if (steps.length === 0) throw new Error('нужен хотя бы один шаг')
  const after = steps.map((s) => s.title).join('; ')
  if (before !== after) {
    addCorrection(db, { tenantId, kind: 'plan', before, after, note: `задача «${taskId}»` })
  }
  const next: TaskPlan = { ...current, summary: input.summary ?? current.summary, steps }
  const now = new Date().toISOString()
  db.prepare('UPDATE task_plan SET payload = ?, updated_at = ? WHERE task_id = ? AND tenant_id = ?')
    .run(JSON.stringify(next), now, taskId, tenantId)
  return { ...next, taskId, updatedAt: now }
}

export interface DelegateInput {
  assigneeName?: string | null
  executor?: 'human' | 'agent'
  due?: string | null
}

export function delegateTask(db: Db, tenantId: string, taskId: string, input: DelegateInput): { ok: boolean } {
  const row = db.prepare('SELECT id FROM task WHERE id = ? AND tenant_id = ?').get(taskId, tenantId) as { id: string } | undefined
  if (!row) throw new Error('задача не найдена')
  const plan = getTaskPlan(db, tenantId, taskId)
  if (plan && input.assigneeName && plan.delegateTo && plan.delegateTo !== input.assigneeName) {
    addCorrection(db, {
      tenantId,
      kind: 'delegation',
      before: plan.delegateTo,
      after: input.assigneeName,
      note: `задача «${taskId}»`,
    })
  }
  const executor = input.executor ?? 'human'
  db.prepare(
    `UPDATE task SET assignee_name = COALESCE(?, assignee_name), executor = ?, kind = ?, due = COALESCE(?, due),
       status = CASE WHEN status IN ('inbox','open') THEN 'todo' ELSE status END, updated_at = ? WHERE id = ?`,
  ).run(input.assigneeName ?? null, executor, executor === 'agent' ? 'agent' : 'own', input.due ?? null, new Date().toISOString(), taskId)
  return { ok: true }
}
