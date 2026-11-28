// FILE: workplace/src/core/telemetry.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Телеметрия шагов: кто, что и когда сделал.
//   SCOPE: запись событий, чтение последних, сводка по типу.
//   DEPENDS: src/db.ts
//   LINKS: docs/spec.md §5.7, docs/implementation-plan.md (A4)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'

export interface TelemetryEvent {
  id: number
  type: string
  entityType: string | null
  entityId: string | null
  actor: string
  payload: string | null
  createdAt: string
}

export function ensureTelemetry(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS telemetry_event (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    type        TEXT NOT NULL,
    entity_type TEXT,
    entity_id   TEXT,
    actor       TEXT NOT NULL,
    payload     TEXT,
    created_at  TEXT NOT NULL
  )`)
  const cols = new Set((db.prepare('PRAGMA table_info(telemetry_event)').all() as { name: string }[]).map((c) => c.name))
  if (!cols.has('tenant_id')) db.exec('ALTER TABLE telemetry_event ADD COLUMN tenant_id TEXT')
  db.exec(`CREATE TRIGGER IF NOT EXISTS telemetry_tenant_fill
    AFTER INSERT ON telemetry_event
    WHEN NEW.tenant_id IS NULL AND NEW.payload IS NOT NULL
    BEGIN
      UPDATE telemetry_event SET tenant_id = json_extract(NEW.payload, '$.tenantId') WHERE id = NEW.id;
    END`)
  db.exec('CREATE INDEX IF NOT EXISTS telemetry_type ON telemetry_event(type, created_at)')
  db.exec('CREATE INDEX IF NOT EXISTS telemetry_tenant ON telemetry_event(tenant_id, created_at)')
}

export function emit(
  db: Db,
  event: { type: string; entityType?: string; entityId?: string; actor?: string; payload?: Record<string, unknown> },
): void {
  ensureTelemetry(db)
  db.prepare(
    'INSERT INTO telemetry_event(type, entity_type, entity_id, actor, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(
    event.type,
    event.entityType ?? null,
    event.entityId ?? null,
    event.actor ?? 'system',
    event.payload ? JSON.stringify(event.payload) : null,
    new Date().toISOString(),
  )
}

export function recentEvents(db: Db, limit = 50, type?: string, tenantId?: string): TelemetryEvent[] {
  ensureTelemetry(db)
  const rows = db.prepare(
    `SELECT id, type, entity_type AS entityType, entity_id AS entityId, actor, payload, created_at AS createdAt
     FROM telemetry_event
     WHERE (? IS NULL OR type = ?) AND (? IS NULL OR tenant_id = ? OR tenant_id IS NULL)
     ORDER BY id DESC LIMIT ?`,
  ).all(type ?? null, type ?? null, tenantId ?? null, tenantId ?? null, limit) as TelemetryEvent[]
  return rows
}

export function countByType(db: Db): { type: string; n: number }[] {
  ensureTelemetry(db)
  return db.prepare('SELECT type, COUNT(1) AS n FROM telemetry_event GROUP BY type ORDER BY n DESC').all() as {
    type: string; n: number
  }[]
}
