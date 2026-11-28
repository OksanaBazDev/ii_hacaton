// FILE: workplace/src/core/calendar-autonomy.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Автоответ на приглашения по порогу: принимать свободное время и предлагать другое при конфликте.
//   SCOPE: конфиг enabled/acceptFree/proposeOnConflict, автоответ через EWS, отметка решения.
//   DEPENDS: src/db.ts, src/api/telegram.ts (settings), src/connectors/calendar-ews.ts
//   LINKS: docs/calendar-invites.md
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { getSetting, setSetting } from '../api/telegram.ts'
import type { InviteScanResult } from './calendar-invites.ts'

export interface CalendarAutonomy {
  enabled: boolean
  acceptFree: boolean
  proposeOnConflict: boolean
}

export const DEFAULT_CALENDAR_AUTONOMY: CalendarAutonomy = {
  enabled: false,
  acceptFree: true,
  proposeOnConflict: true,
}

const KEY = 'calendar:autonomy'

export function loadCalendarAutonomy(db: Db): CalendarAutonomy {
  const raw = getSetting(db, KEY)
  if (!raw) return DEFAULT_CALENDAR_AUTONOMY
  try {
    const parsed = JSON.parse(raw) as Partial<CalendarAutonomy>
    return {
      enabled: parsed.enabled === true,
      acceptFree: parsed.acceptFree !== false,
      proposeOnConflict: parsed.proposeOnConflict !== false,
    }
  } catch {
    return DEFAULT_CALENDAR_AUTONOMY
  }
}

export function saveCalendarAutonomy(db: Db, patch: Partial<CalendarAutonomy>): CalendarAutonomy {
  const current = loadCalendarAutonomy(db)
  const next: CalendarAutonomy = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    acceptFree: typeof patch.acceptFree === 'boolean' ? patch.acceptFree : current.acceptFree,
    proposeOnConflict: typeof patch.proposeOnConflict === 'boolean' ? patch.proposeOnConflict : current.proposeOnConflict,
  }
  setSetting(db, KEY, JSON.stringify(next))
  return next
}

export interface AutoRespondResult {
  sent: number
  failed: number
  skipped: number
}

export async function autoRespondInvites(
  db: Db,
  items: InviteScanResult['items'],
  autonomy: CalendarAutonomy,
): Promise<AutoRespondResult> {
  const result: AutoRespondResult = { sent: 0, failed: 0, skipped: 0 }
  if (!autonomy.enabled || items.length === 0) {
    result.skipped = items.length
    return result
  }
  const { CalendarEwsClient } = await import('../connectors/calendar-ews.ts')
  const client = new CalendarEwsClient()
  for (const item of items) {
    let action: 'accept' | 'decline' | null = null
    if (!item.conflict && autonomy.acceptFree) action = 'accept'
    else if (item.conflict && item.proposedStart && item.proposedEnd && autonomy.proposeOnConflict) action = 'decline'
    if (!action) {
      result.skipped++
      continue
    }
    try {
      await client.respond({
        uid: item.uid,
        action,
        proposedStart: action === 'decline' ? item.proposedStart ?? undefined : undefined,
        proposedEnd: action === 'decline' ? item.proposedEnd ?? undefined : undefined,
        comment: action === 'decline' ? 'Предлагаю другое время' : undefined,
      })
      db.prepare("UPDATE triage_decision SET status = 'approved' WHERE id = ?").run(item.decisionId)
      result.sent++
    } catch {
      result.failed++
    }
  }
  return result
}
