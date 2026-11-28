// FILE: workplace/src/core/stats.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Единый расчёт экономии времени: всего и по неделям.
//   SCOPE: письма/решения, протоколы, агентские задачи; недельные срезы за 6 недель.
//   DEPENDS: src/db.ts
//   LINKS: src/mcp/server.ts (stats), src/api/telegram.ts (/stats)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'

export interface WeekStat {
  week: string
  label: string
  decisions: number
  protocols: number
  agentTasks: number
  minutes: number
  hours: number
}

export interface SavedStats {
  emailsHandled: number
  protocols: number
  agentTasksDone: number
  savedMinutes: number
  savedHours: number
  weekly: WeekStat[]
}

interface CountRow {
  week: string
  n: number
}

function weekRows(db: Db, sql: string, ...params: unknown[]): Map<string, number> {
  const rows = db.prepare(sql).all(...params) as CountRow[]
  return new Map(rows.map((r) => [r.week, r.n]))
}

export function weeklyLabel(week: string): string {
  const [year, number] = week.split('-')
  return `нед. ${number} (${year})`
}

export function savedStats(db: Db, tenantId: string, weeks = 6): SavedStats {
  const decisions = db.prepare(
    "SELECT COUNT(1) AS n FROM triage_decision WHERE tenant_id = ? AND action IN ('авто','в_сводку','игнорировать')",
  ).get(tenantId) as { n: number }
  const protocols = db.prepare('SELECT COUNT(1) AS n FROM protocol WHERE tenant_id = ?').get(tenantId) as { n: number }
  const agentTasks = db.prepare(
    "SELECT COUNT(1) AS n FROM task WHERE tenant_id = ? AND executor = 'agent' AND status = 'done'",
  ).get(tenantId) as { n: number }

  const decisionWeeks = weekRows(
    db,
    `SELECT strftime('%Y-%W', created_at) AS week, COUNT(1) AS n FROM triage_decision
     WHERE tenant_id = ? AND action IN ('авто','в_сводку','игнорировать') GROUP BY week`,
    tenantId,
  )
  const protocolWeeks = weekRows(
    db,
    `SELECT strftime('%Y-%W', created_at) AS week, COUNT(1) AS n FROM protocol
     WHERE tenant_id = ? GROUP BY week`,
    tenantId,
  )
  const taskWeeks = weekRows(
    db,
    `SELECT strftime('%Y-%W', COALESCE(closed_at, updated_at)) AS week, COUNT(1) AS n FROM task
     WHERE tenant_id = ? AND executor = 'agent' AND status = 'done' GROUP BY week`,
    tenantId,
  )

  const keys = [...new Set([...decisionWeeks.keys(), ...protocolWeeks.keys(), ...taskWeeks.keys()])]
    .filter((k) => k && k !== '')
    .sort()
    .slice(-weeks)
  const weekly = keys.map((week) => {
    const d = decisionWeeks.get(week) ?? 0
    const p = protocolWeeks.get(week) ?? 0
    const t = taskWeeks.get(week) ?? 0
    const minutes = d * 3 + p * 20 + t * 15
    return { week, label: weeklyLabel(week), decisions: d, protocols: p, agentTasks: t, minutes, hours: Math.round((minutes / 60) * 10) / 10 }
  })

  const minutes = decisions.n * 3 + protocols.n * 20 + agentTasks.n * 15
  return {
    emailsHandled: decisions.n,
    protocols: protocols.n,
    agentTasksDone: agentTasks.n,
    savedMinutes: minutes,
    savedHours: Math.round((minutes / 60) * 10) / 10,
    weekly,
  }
}
