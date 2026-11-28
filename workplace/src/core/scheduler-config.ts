// FILE: workplace/src/core/scheduler-config.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Настройки расписания дайджестов и напоминаний, редактируемые из UI.
//   SCOPE: чтение/сохранение времён в app_setting, значения по умолчанию.
//   DEPENDS: src/api/telegram.ts (getSetting/setSetting)
//   LINKS: docs/ui-audit.md (настройки планировщика)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { getSetting, setSetting } from '../api/telegram.ts'

export interface SchedulerConfig {
  morning: string
  evening: string
  queue: string
  deadlines: string
  weekly: string
  workdays: number[]
  tz: string
}

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  morning: '08:30',
  evening: '17:00',
  queue: '09:00',
  deadlines: '09:10',
  weekly: '17:30',
  workdays: [1, 2, 3, 4, 5],
  tz: 'Europe/Moscow',
}

const KEY = 'scheduler:config'
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

export function loadSchedulerConfig(db: Db): SchedulerConfig {
  const raw = getSetting(db, KEY)
  if (!raw) return DEFAULT_SCHEDULER_CONFIG
  try {
    const parsed = JSON.parse(raw) as Partial<SchedulerConfig>
    return {
      morning: TIME_RE.test(parsed.morning ?? '') ? parsed.morning! : DEFAULT_SCHEDULER_CONFIG.morning,
      evening: TIME_RE.test(parsed.evening ?? '') ? parsed.evening! : DEFAULT_SCHEDULER_CONFIG.evening,
      queue: TIME_RE.test(parsed.queue ?? '') ? parsed.queue! : DEFAULT_SCHEDULER_CONFIG.queue,
      deadlines: TIME_RE.test(parsed.deadlines ?? '') ? parsed.deadlines! : DEFAULT_SCHEDULER_CONFIG.deadlines,
      weekly: TIME_RE.test(parsed.weekly ?? '') ? parsed.weekly! : DEFAULT_SCHEDULER_CONFIG.weekly,
      workdays: Array.isArray(parsed.workdays) && parsed.workdays.length > 0
        ? parsed.workdays.filter((d) => Number.isInteger(d) && d >= 1 && d <= 7)
        : DEFAULT_SCHEDULER_CONFIG.workdays,
      tz: parsed.tz === 'Europe/Moscow' ? parsed.tz : DEFAULT_SCHEDULER_CONFIG.tz,
    }
  } catch {
    return DEFAULT_SCHEDULER_CONFIG
  }
}

export function saveSchedulerConfig(db: Db, patch: Partial<SchedulerConfig>): SchedulerConfig {
  const current = loadSchedulerConfig(db)
  const next: SchedulerConfig = { ...current }
  for (const field of ['morning', 'evening', 'queue', 'deadlines', 'weekly'] as const) {
    const value = patch[field]
    if (typeof value === 'string' && TIME_RE.test(value)) next[field] = value
  }
  if (Array.isArray(patch.workdays)) {
    const days = patch.workdays.filter((d) => Number.isInteger(d) && d >= 1 && d <= 7)
    if (days.length > 0) next.workdays = days
  }
  setSetting(db, KEY, JSON.stringify(next))
  return next
}
