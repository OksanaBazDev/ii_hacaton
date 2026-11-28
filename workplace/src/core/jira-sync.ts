// FILE: workplace/src/core/jira-sync.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Обратная синхронизация статусов из Jira в задачи трекера.
//   SCOPE: маппинг статусов, чтение по ключу, обновление с проверкой перехода.
//   DEPENDS: src/db.ts, src/core/task-model.ts, src/core/telemetry.ts
//   LINKS: docs/design-remaining.md §4
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { canTransition, ensureTaskModel, moveTask, pathTo, type TaskStatus } from './task-model.ts'
import { emit } from './telemetry.ts'

export function mapJiraStatus(name: string): TaskStatus | null {
  const value = name.toLowerCase().trim()
  if (/^(open|открыт|backlog|to do|к выполнению|новая)$/.test(value)) return 'todo'
  if (/in progress|в работе|в "?работе"?/.test(value)) return 'in_progress'
  if (/review|на проверке|ревью/.test(value)) return 'review'
  if (/done|closed|закрыт|готово|resolved|выполнено/.test(value)) return 'done'
  return null
}

export interface JiraIssueStatus {
  status: string
}

export interface PullDeps {
  tenantId: string
  fetchIssue: (key: string) => Promise<JiraIssueStatus>
}

export interface PullResult {
  checked: number
  updated: number
  skipped: number
  unknown: number
  failed: number
}

export async function pullJiraStatuses(db: Db, deps: PullDeps): Promise<PullResult> {
  ensureTaskModel(db)
  const rows = db.prepare(
    `SELECT t.id AS task_id, t.status AS task_status, l.external_id AS external_id
     FROM task t JOIN external_link l ON l.entity_id = t.id AND l.entity_type = 'task'
     WHERE t.tenant_id = ? AND l.system = 'jira-develonica' AND t.status NOT IN ('done','cancelled')`,
  ).all(deps.tenantId) as { task_id: string; task_status: string; external_id: string }[]

  const result: PullResult = { checked: 0, updated: 0, skipped: 0, unknown: 0, failed: 0 }

  for (const row of rows) {
    result.checked++
    try {
      const issue = await deps.fetchIssue(row.external_id)
      const mapped = mapJiraStatus(issue.status)
      if (!mapped) {
        result.unknown++
        emit(db, { type: 'sync.unknown', entityType: 'task', entityId: row.task_id, actor: 'jira-sync', payload: { status: issue.status } })
        continue
      }
      if (mapped === row.task_status) continue
      const path = canTransition(row.task_status, mapped) ? [mapped] : pathTo(row.task_status, mapped)
      if (!path || path.length === 0) {
        result.skipped++
        emit(db, {
          type: 'sync.skipped',
          entityType: 'task',
          entityId: row.task_id,
          actor: 'jira-sync',
          payload: { from: row.task_status, to: mapped },
        })
        continue
      }
      for (const step of path) moveTask(db, row.task_id, step)
      result.updated++
      emit(db, {
        type: 'sync.updated',
        entityType: 'task',
        entityId: row.task_id,
        actor: 'jira-sync',
        payload: { from: row.task_status, to: mapped, path, issue: row.external_id },
      })
    } catch (e) {
      result.failed++
      emit(db, {
        type: 'sync.failed',
        entityType: 'task',
        entityId: row.task_id,
        actor: 'jira-sync',
        payload: { error: e instanceof Error ? e.message : String(e) },
      })
    }
  }

  emit(db, { type: 'sync.checked', entityType: 'tenant', entityId: deps.tenantId, actor: 'jira-sync', payload: { ...result } })
  return result
}
