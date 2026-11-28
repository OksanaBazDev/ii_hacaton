// FILE: workplace/src/core/notifications.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Пауза уведомлений: временно не присылать дайджесты и напоминания.
//   SCOPE: поставить/снять паузу, проверить состояние.
//   DEPENDS: src/api/telegram.ts (app_setting)
//   LINKS: docs/scenarios-100.md (сценарий 9)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { getSetting, setSetting } from '../api/telegram.ts'

const KEY = 'notifications_paused_until'

export function pauseNotifications(db: Db, minutes: number): string {
  const until = new Date(Date.now() + Math.max(1, minutes) * 60_000).toISOString()
  setSetting(db, KEY, until)
  return until
}

export function resumeNotifications(db: Db): void {
  setSetting(db, KEY, '')
}

export function pausedUntil(db: Db): string | null {
  const value = getSetting(db, KEY)
  return value && value.length > 0 ? value : null
}

export function isPaused(db: Db, now = new Date()): boolean {
  const until = pausedUntil(db)
  if (!until) return false
  const date = new Date(until)
  if (Number.isNaN(date.getTime())) return false
  return date.getTime() > now.getTime()
}
