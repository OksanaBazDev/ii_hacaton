// FILE: workplace/src/core/task-model.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Модель задачи: вид, исполнитель, статусы и допустимые переходы.
//   SCOPE: типы, миграция колонок, валидация переходов, создание задачи.
//   DEPENDS: src/db.ts
//   LINKS: docs/spec.md §5.4, docs/implementation-plan.md (A1)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { logEvent } from '../db.ts'
import { emit } from './telemetry.ts'

export type TaskKind = 'meeting' | 'own' | 'control'
export type TaskExecutor = 'human' | 'agent'
export type TaskStatus = 'draft' | 'inbox' | 'todo' | 'in_progress' | 'review' | 'done' | 'cancelled'

export const TASK_STATUSES: TaskStatus[] = ['draft', 'inbox', 'todo', 'in_progress', 'review', 'done', 'cancelled']

const TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  draft: ['inbox', 'cancelled'],
  inbox: ['todo', 'cancelled'],
  todo: ['in_progress', 'cancelled'],
  in_progress: ['review', 'done', 'cancelled'],
  review: ['done', 'in_progress', 'cancelled'],
  done: [],
  cancelled: [],
}

export function canTransition(from: string, to: string): boolean {
  if (from === to) return true
  if (!(from in TRANSITIONS)) return false
  return (TRANSITIONS[from as TaskStatus] ?? []).includes(to as TaskStatus)
}

export function pathTo(from: string, to: string): TaskStatus[] | null {
  if (from === to) return []
  if (!(from in TRANSITIONS)) return null
  const queue: { status: TaskStatus; path: TaskStatus[] }[] = [{ status: from as TaskStatus, path: [] }]
  const visited = new Set<string>([from])
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const next of TRANSITIONS[current.status] ?? []) {
      if (visited.has(next)) continue
      const path = [...current.path, next]
      if (next === to) return path
      visited.add(next)
      queue.push({ status: next, path })
    }
  }
  return null
}

export function isValidKind(kind: string): kind is TaskKind {
  return kind === 'meeting' || kind === 'own' || kind === 'control'
}

export function isValidExecutor(executor: string): executor is TaskExecutor {
  return executor === 'human' || executor === 'agent'
}

export function ensureTaskModel(db: Db): void {
  const cols = new Set((db.prepare('PRAGMA table_info(task)').all() as { name: string }[]).map((c) => c.name))
  if (!cols.has('kind')) db.exec("ALTER TABLE task ADD COLUMN kind TEXT NOT NULL DEFAULT 'own'")
  if (!cols.has('executor')) db.exec("ALTER TABLE task ADD COLUMN executor TEXT NOT NULL DEFAULT 'human'")
  if (!cols.has('agent_state')) db.exec('ALTER TABLE task ADD COLUMN agent_state TEXT')
  if (!cols.has('assignee_name')) db.exec('ALTER TABLE task ADD COLUMN assignee_name TEXT')
  if (!cols.has('source_protocol_id')) db.exec('ALTER TABLE task ADD COLUMN source_protocol_id TEXT')
  if (!cols.has('source_index')) db.exec('ALTER TABLE task ADD COLUMN source_index INTEGER')
}

export interface NewTask {
  id: string
  tenantId: string
  title: string
  description?: string | null
  kind?: TaskKind
  executor?: TaskExecutor
  status?: TaskStatus
  priority?: 'low' | 'normal' | 'high'
  due?: string | null
  assigneeName?: string | null
  projectId?: string | null
  sourceProtocolId?: string | null
}

export function createTask(db: Db, input: NewTask): { id: string; status: TaskStatus } {
  ensureTaskModel(db)
  const kind = input.kind ?? 'own'
  const executor = input.executor ?? 'human'
  const status = input.status ?? 'inbox'
  if (!isValidKind(kind)) throw new Error(`неизвестный вид задачи: ${kind}`)
  if (!isValidExecutor(executor)) throw new Error(`неизвестный исполнитель: ${executor}`)
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO task(id, tenant_id, title, description, status, priority, kind, executor,
       assignee_name, due, project_id, source_protocol_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id, input.tenantId, input.title, input.description ?? null, status,
    input.priority ?? 'normal', kind, executor, input.assigneeName ?? null,
    input.due ?? null, input.projectId ?? null, input.sourceProtocolId ?? null, now, now,
  )
  logEvent(db, 'task.created', { type: 'task', id: input.id }, { kind, executor, status })
  emit(db, { type: 'task.created', entityType: 'task', entityId: input.id, actor: 'system', payload: { kind, executor, status, tenantId: input.tenantId } })
  return { id: input.id, status }
}

export function moveTask(db: Db, taskId: string, to: TaskStatus): void {
  const row = db.prepare('SELECT status, tenant_id FROM task WHERE id = ?').get(taskId) as { status: string; tenant_id: string } | undefined
  if (!row) throw new Error(`задача не найдена: ${taskId}`)
  if (!canTransition(row.status, to)) throw new Error(`недопустимый переход ${row.status} → ${to}`)
  const now = new Date().toISOString()
  db.prepare('UPDATE task SET status = ?, updated_at = ?, closed_at = ? WHERE id = ?')
    .run(to, now, to === 'done' || to === 'cancelled' ? now : null, taskId)
  logEvent(db, 'task.moved', { type: 'task', id: taskId }, { from: row.status, to })
  emit(db, { type: 'task.moved', entityType: 'task', entityId: taskId, actor: 'system', payload: { from: row.status, to, tenantId: row.tenant_id } })
}

