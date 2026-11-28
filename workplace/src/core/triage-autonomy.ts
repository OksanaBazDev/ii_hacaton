// FILE: workplace/src/core/triage-autonomy.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Порог автономности триажа: какие действия модель может применять без утверждения.
//   SCOPE: конфиг enabled/allowed, загрузка и сохранение, проверка допустимости.
//   DEPENDS: src/api/telegram.ts (getSetting/setSetting)
//   LINKS: docs/ui-audit.md (порог автономности)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { getSetting, setSetting } from '../api/telegram.ts'
import { TRIAGE_ACTIONS, type TriageAction } from './triage-rules.ts'

export interface TriageAutonomy {
  enabled: boolean
  allowed: TriageAction[]
}

export const DEFAULT_TRIAGE_AUTONOMY: TriageAutonomy = {
  enabled: false,
  allowed: ['авто', 'в_сводку', 'игнорировать'],
}

const KEY = 'triage:autonomy'

export function loadTriageAutonomy(db: Db): TriageAutonomy {
  const raw = getSetting(db, KEY)
  if (!raw) return DEFAULT_TRIAGE_AUTONOMY
  try {
    const parsed = JSON.parse(raw) as Partial<TriageAutonomy>
    const allowed = Array.isArray(parsed.allowed)
      ? parsed.allowed.filter((a): a is TriageAction => (TRIAGE_ACTIONS as readonly string[]).includes(a))
      : DEFAULT_TRIAGE_AUTONOMY.allowed
    return { enabled: parsed.enabled === true, allowed }
  } catch {
    return DEFAULT_TRIAGE_AUTONOMY
  }
}

export function saveTriageAutonomy(db: Db, patch: Partial<TriageAutonomy>): TriageAutonomy {
  const current = loadTriageAutonomy(db)
  const next: TriageAutonomy = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    allowed: Array.isArray(patch.allowed)
      ? patch.allowed.filter((a): a is TriageAction => (TRIAGE_ACTIONS as readonly string[]).includes(a))
      : current.allowed,
  }
  setSetting(db, KEY, JSON.stringify(next))
  return next
}

export function canAutoApply(config: TriageAutonomy, action: string): boolean {
  return config.enabled && (config.allowed as string[]).includes(action)
}
