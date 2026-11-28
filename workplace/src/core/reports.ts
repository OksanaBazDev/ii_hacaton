// FILE: workplace/src/core/reports.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Тексты вечернего и недельного отчётов: закрытые задачи, решения, протоколы, экономия времени.
//   SCOPE: buildEveningSummary (день), buildWeeklySummary (неделя); только чтение SQLite.
//   DEPENDS: src/db.ts, src/core/stats.ts, src/ingest/calendar-store.ts
//   LINKS: scripts/scheduler.ts (задачи evening/weekly), scripts/reports-preview.ts
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   buildEveningSummary - «Итоги дня»: встречи, задачи по статусам, решения, экономия
//   buildWeeklySummary - «Отчёт за неделю»: решения, протоколы, закрытые задачи, экономия
// END_MODULE_MAP

import type { Db } from '../db.ts'
import { savedStats } from './stats.ts'
import { eventsForDay } from '../ingest/calendar-store.ts'

export async function buildEveningSummary(
  db: Db,
  tenantId: string,
  date = process.env.DEMO_TODAY || new Date().toISOString().slice(0, 10),
): Promise<string> {
  const tasks = db.prepare(
    `SELECT status, COUNT(1) AS n FROM task WHERE tenant_id = ? GROUP BY status`,
  ).all(tenantId) as { status: string; n: number }[]
  const byStatus = Object.fromEntries(tasks.map((t) => [t.status, t.n]))
  const overdue = (db.prepare(
    `SELECT COUNT(1) AS n FROM task WHERE tenant_id = ? AND status NOT IN ('done','cancelled') AND due IS NOT NULL AND due < ?`,
  ).get(tenantId, date) as { n: number }).n
  const decisions = db.prepare(
    `SELECT status, COUNT(1) AS n FROM triage_decision WHERE tenant_id = ? AND status IN ('approved','rejected') GROUP BY status`,
  ).all(tenantId) as { status: string; n: number }[]
  const dec = Object.fromEntries(decisions.map((d) => [d.status, d.n]))
  const stats = savedStats(db, tenantId)
  const events = eventsForDay(db, tenantId, date)
  return [
    `Итоги дня ${date}`,
    `Встреч: ${events.length}`,
    `Задач закрыто: ${byStatus.done ?? 0}, в работе: ${byStatus.in_progress ?? 0}, просрочено: ${overdue}`,
    `Решений утверждено: ${dec.approved ?? 0}, отклонено: ${dec.rejected ?? 0}`,
    `Освобождено за неделю: ${stats.savedHours} ч (писем ${stats.emailsHandled}, протоколов ${stats.protocols})`,
    overdue > 0 ? 'Проверьте просроченные задачи в разделе «Задачи».' : 'Все сроки под контролем.',
  ].join('\n')
}

export async function buildWeeklySummary(db: Db, tenantId: string): Promise<string> {
  const stats = savedStats(db, tenantId)
  const decisions = db.prepare(
    `SELECT status, COUNT(1) AS n FROM triage_decision WHERE tenant_id = ? AND status IN ('approved','rejected') GROUP BY status`,
  ).all(tenantId) as { status: string; n: number }[]
  const dec = Object.fromEntries(decisions.map((d) => [d.status, d.n]))
  const protocols = (db.prepare('SELECT COUNT(1) AS n FROM protocol WHERE tenant_id = ?').get(tenantId) as { n: number }).n
  const done = (db.prepare("SELECT COUNT(1) AS n FROM task WHERE tenant_id = ? AND status = 'done'").get(tenantId) as { n: number }).n
  return [
    'Отчёт за неделю',
    `Решений обработано: ${(dec.approved ?? 0) + (dec.rejected ?? 0)} (утверждено ${dec.approved ?? 0}, отклонено ${dec.rejected ?? 0})`,
    `Протоколов: ${protocols}`,
    `Задач закрыто: ${done}`,
    `Освобождено: ${stats.savedHours} ч (писем ${stats.emailsHandled}, протоколов ${stats.protocols}, задач агента ${stats.agentTasksDone})`,
    'Хороших выходных!',
  ].join('\n')
}
