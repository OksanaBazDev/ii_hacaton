// FILE: workplace/src/core/scheduler.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Расписание фоновых задач: утренний дайджест, вечерний итог, очередь агента.
//   SCOPE: расчёт «пора ли», следующий запуск, идемпотентный тик, состояние в app_setting.
//   DEPENDS: src/db.ts, src/api/telegram.ts
//   LINKS: docs/design-remaining.md §1
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { getSetting, setSetting } from '../api/telegram.ts'
import { emit } from './telemetry.ts'

export interface Schedule {
  at: string
  tz: string
  days: 'workdays' | 'all'
  weekdays?: number[]
}

export interface ZonedParts {
  date: string
  minutes: number
  weekday: number
}

export function zonedParts(now: Date, tz: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
  })
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]))
  const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    weekday: weekdayMap[parts.weekday] ?? 0,
  }
}

export function parseAt(at: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(at.trim())
  if (!match) throw new Error(`неверное время расписания: ${at}`)
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) throw new Error(`неверное время расписания: ${at}`)
  return hours * 60 + minutes
}

export function isDue(now: Date, schedule: Schedule, lastRunIso: string | null): boolean {
  const nowParts = zonedParts(now, schedule.tz)
  if (schedule.weekdays && schedule.weekdays.length > 0) {
    if (!schedule.weekdays.includes(nowParts.weekday)) return false
  } else if (schedule.days === 'workdays' && (nowParts.weekday === 0 || nowParts.weekday === 6)) return false
  if (nowParts.minutes < parseAt(schedule.at)) return false
  if (!lastRunIso) return true
  const last = new Date(lastRunIso)
  if (Number.isNaN(last.getTime())) return true
  return zonedParts(last, schedule.tz).date !== nowParts.date
}

export function nextRun(now: Date, schedule: Schedule): Date {
  const target = parseAt(schedule.at)
  const nowParts = zonedParts(now, schedule.tz)
  const deltaMinutes = nowParts.minutes < target ? target - nowParts.minutes : 24 * 60 - nowParts.minutes + target
  const next = new Date(now.getTime() + deltaMinutes * 60_000)
  if (schedule.weekdays && schedule.weekdays.length > 0) {
    let guard = 0
    while (!schedule.weekdays.includes(zonedParts(next, schedule.tz).weekday) && guard < 8) {
      next.setTime(next.getTime() + 24 * 60 * 60_000)
      guard++
    }
  } else if (schedule.days === 'workdays') {
    let guard = 0
    while ((zonedParts(next, schedule.tz).weekday === 0 || zonedParts(next, schedule.tz).weekday === 6) && guard < 4) {
      next.setTime(next.getTime() + 24 * 60 * 60_000)
      guard++
    }
  }
  return next
}

export interface SchedulerJob {
  id: string
  schedule: Schedule
  run: () => Promise<void>
}

export interface SchedulerDeps {
  jobs: SchedulerJob[]
  now?: () => Date
  paused?: () => boolean
}

export async function runSchedulerTick(db: Db, deps: SchedulerDeps): Promise<{ fired: string[]; failed: string[]; paused: string[] }> {
  const now = deps.now ? deps.now() : new Date()
  const fired: string[] = []
  const failed: string[] = []
  const pausedJobs: string[] = []

  for (const job of deps.jobs) {
    const key = `scheduler:${job.id}`
    const lastRun = getSetting(db, key) ?? null
    if (!isDue(now, job.schedule, lastRun)) continue
    if (deps.paused?.()) {
      setSetting(db, key, now.toISOString())
      pausedJobs.push(job.id)
      emit(db, { type: 'scheduler.paused', entityType: 'job', entityId: job.id, actor: 'scheduler' })
      continue
    }
    try {
      await job.run()
      setSetting(db, key, now.toISOString())
      fired.push(job.id)
      emit(db, { type: 'scheduler.fired', entityType: 'job', entityId: job.id, actor: 'scheduler' })
    } catch (e) {
      failed.push(job.id)
      emit(db, {
        type: 'scheduler.failed',
        entityType: 'job',
        entityId: job.id,
        actor: 'scheduler',
        payload: { error: e instanceof Error ? e.message : String(e) },
      })
    }
  }
  return { fired, failed, paused: pausedJobs }
}

export const DEFAULT_SCHEDULES = {
  morning: { at: '08:30', tz: 'Europe/Moscow', days: 'workdays' } as Schedule,
  evening: { at: '17:00', tz: 'Europe/Moscow', days: 'workdays' } as Schedule,
  agentQueue: { at: '09:00', tz: 'Europe/Moscow', days: 'workdays' } as Schedule,
}
