// FILE: workplace/src/core/integrations.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Привязки тенанта к внешним системам: Jira, Confluence, календарь.
//   SCOPE: хранение, upsert, выборка по тенанту и виду, пространство Confluence.
//   DEPENDS: src/db.ts
//   LINKS: docs/spec.md §5, docs/atlassian-access.md
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'

export type IntegrationKind = 'jira' | 'confluence' | 'calendar' | 'mail'

export interface Integration {
  id: string
  tenantId: string
  kind: IntegrationKind
  system: string
  baseUrl: string
  target: string | null
  enabled: boolean
  config: Record<string, unknown>
}

export function ensureIntegrationsTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS tenant_integration (
    id         TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    kind       TEXT NOT NULL,
    system     TEXT NOT NULL,
    base_url   TEXT NOT NULL,
    target     TEXT,
    enabled    INTEGER NOT NULL DEFAULT 1,
    config     TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    UNIQUE (tenant_id, kind, system)
  )`)
}

export function setIntegration(
  db: Db,
  input: { tenantId: string; kind: IntegrationKind; system: string; baseUrl: string; target?: string | null; enabled?: boolean; config?: Record<string, unknown> },
): Integration {
  ensureIntegrationsTable(db)
  const id = `${input.tenantId}:${input.kind}:${input.system}`
  db.prepare(
    `INSERT INTO tenant_integration(id, tenant_id, kind, system, base_url, target, enabled, config, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, kind, system) DO UPDATE SET
       base_url = excluded.base_url, target = excluded.target, enabled = excluded.enabled, config = excluded.config`,
  ).run(
    id, input.tenantId, input.kind, input.system, input.baseUrl, input.target ?? null,
    input.enabled === false ? 0 : 1, JSON.stringify(input.config ?? {}), new Date().toISOString(),
  )
  return getIntegration(db, input.tenantId, input.kind, input.system)!
}

function toIntegration(row: Record<string, unknown>): Integration {
  let config: Record<string, unknown> = {}
  try {
    config = JSON.parse(String(row.config ?? '{}')) as Record<string, unknown>
  } catch {
    config = {}
  }
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    kind: row.kind as IntegrationKind,
    system: String(row.system),
    baseUrl: String(row.base_url),
    target: (row.target as string | null) ?? null,
    enabled: Number(row.enabled) === 1,
    config,
  }
}

export function getIntegration(db: Db, tenantId: string, kind: IntegrationKind, system?: string): Integration | null {
  ensureIntegrationsTable(db)
  const row = system
    ? db.prepare('SELECT * FROM tenant_integration WHERE tenant_id = ? AND kind = ? AND system = ?').get(tenantId, kind, system)
    : db.prepare("SELECT * FROM tenant_integration WHERE tenant_id = ? AND kind = ? AND enabled = 1 ORDER BY system LIMIT 1").get(tenantId, kind)
  return row ? toIntegration(row as Record<string, unknown>) : null
}

export function listIntegrations(db: Db, tenantId?: string): Integration[] {
  ensureIntegrationsTable(db)
  const rows = tenantId
    ? db.prepare('SELECT * FROM tenant_integration WHERE tenant_id = ? ORDER BY kind, system').all(tenantId)
    : db.prepare('SELECT * FROM tenant_integration ORDER BY tenant_id, kind, system').all()
  return (rows as Record<string, unknown>[]).map(toIntegration)
}

export function resolveConfluenceSpace(db: Db, tenantId: string): string | null {
  const integration = getIntegration(db, tenantId, 'confluence')
  return integration?.target ?? null
}

export function seedIntegrations(db: Db): void {
  setIntegration(db, { tenantId: 'develonica', kind: 'confluence', system: 'develonica', baseUrl: 'https://conf.develonica.group', target: 'DTCQ' })
  setIntegration(db, { tenantId: 'develonica', kind: 'jira', system: 'develonica', baseUrl: 'https://jira.develonica.group', target: null })
  setIntegration(db, { tenantId: 'develonica', kind: 'calendar', system: 'develonica', baseUrl: 'ews://mail.softline.com', target: 'mailbox_develonica' })
  setIntegration(db, { tenantId: 'alfa', kind: 'jira', system: 'alfa', baseUrl: 'https://jira.moscow.alfaintra.net', target: null })
  setIntegration(db, { tenantId: 'alfa', kind: 'confluence', system: 'alfa', baseUrl: 'https://confluence.moscow.alfaintra.net', target: null })
}
