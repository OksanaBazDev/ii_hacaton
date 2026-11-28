// FILE: workplace/src/core/deadlines.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Контроль сроков: просроченные и сегодняшние задачи.
//   SCOPE: выборка по дате, текст напоминания.
//   DEPENDS: src/db.ts
//   LINKS: docs/scenarios.md (сценарий 5)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'

export interface DueTask {
  id: string
  title: string
  due: string
  status: string
  assignee_name: string | null
}

export interface DueResult {
  overdue: DueTask[]
  today: DueTask[]
}

export function dueTasks(db: Db, tenantId: string, date: string): DueResult {
  const rows = db.prepare(
    `SELECT id, title, due, status, assignee_name FROM task
     WHERE tenant_id = ? AND due IS NOT NULL AND status NOT IN ('done','cancelled') AND due <= ?
     ORDER BY due`,
  ).all(tenantId, date) as DueTask[]
  return {
    overdue: rows.filter((t) => t.due < date),
    today: rows.filter((t) => t.due === date),
  }
}

export function renderDueMessage(result: DueResult): string {
  if (result.overdue.length === 0 && result.today.length === 0) return ''
  const lines = ['Сроки:']
  for (const task of result.overdue) lines.push(`❗ просрочено (${task.due}): ${task.title}`)
  for (const task of result.today) lines.push(`⏰ сегодня: ${task.title}`)
  return lines.join('\n')
}
