// FILE: workplace/src/core/access.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Права и аудит: проверка тенанта и запись действий пользователя.
//   SCOPE: requireTenant, audit, список аудита.
//   DEPENDS: src/db.ts, src/core/telemetry.ts
//   LINKS: docs/implementation-plan.md (H1)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { emit, recentEvents } from './telemetry.ts'

export function requireTenant(db: Db, tenantId: string): { id: string } {
  if (!tenantId) throw new Error('не указан тенант')
  const row = db.prepare('SELECT id FROM tenant WHERE id = ?').get(tenantId) as { id: string } | undefined
  if (!row) throw new Error(`неизвестный тенант: ${tenantId}`)
  return row
}

export function audit(
  db: Db,
  input: { actor: string; action: string; tenantId: string; entityType?: string; entityId?: string; payload?: Record<string, unknown> },
): void {
  requireTenant(db, input.tenantId)
  emit(db, {
    type: `audit.${input.action}`,
    entityType: input.entityType,
    entityId: input.entityId,
    actor: input.actor,
    payload: { tenantId: input.tenantId, ...(input.payload ?? {}) },
  })
}

export function auditTrail(db: Db, tenantId: string, limit = 50) {
  return recentEvents(db, 500)
    .filter((e) => e.type.startsWith('audit.') && (e.payload ?? '').includes(`"tenantId":"${tenantId}"`))
    .slice(0, limit)
}
