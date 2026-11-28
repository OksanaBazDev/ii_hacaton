// FILE: workplace/src/core/tenants.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Онбординг второго руководителя: тенант, чат, профиль.
//   SCOPE: создание тенанта, привязка чата, поиск тенанта по чату, список.
//   DEPENDS: src/db.ts, src/api/telegram.ts (settings)
//   LINKS: docs/implementation-plan.md (H4)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { logEvent } from '../db.ts'
import { getSetting, setSetting } from '../api/telegram.ts'

export interface TenantInfo {
  id: string
  name: string
  chatId: string | null
  profilePath: string | null
}

export function createTenant(db: Db, input: { id: string; name: string; chatId?: string; profilePath?: string }): TenantInfo {
  if (!input.id || !input.name) throw new Error('нужны id и name тенанта')
  db.prepare('INSERT INTO tenant(id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name')
    .run(input.id, input.name)
  if (input.chatId) setSetting(db, `tenant_chat:${input.id}`, String(input.chatId))
  if (input.profilePath) setSetting(db, `tenant_profile:${input.id}`, input.profilePath)
  logEvent(db, 'tenant.created', { type: 'tenant', id: input.id }, { name: input.name })
  return getTenant(db, input.id)!
}

export function getTenant(db: Db, id: string): TenantInfo | null {
  const row = db.prepare('SELECT id, name FROM tenant WHERE id = ?').get(id) as { id: string; name: string } | undefined
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    chatId: getSetting(db, `tenant_chat:${row.id}`) ?? null,
    profilePath: getSetting(db, `tenant_profile:${row.id}`) ?? null,
  }
}

export function tenantByChat(db: Db, chatId: string | number): TenantInfo | null {
  const key = String(chatId)
  const rows = db.prepare('SELECT id, name FROM tenant ORDER BY id').all() as { id: string; name: string }[]
  for (const row of rows) {
    if (getSetting(db, `tenant_chat:${row.id}`) === key) return getTenant(db, row.id)
  }
  return null
}

export function listTenants(db: Db): TenantInfo[] {
  const rows = db.prepare('SELECT id, name FROM tenant ORDER BY id').all() as { id: string; name: string }[]
  return rows.map((r) => getTenant(db, r.id)!).filter(Boolean)
}
