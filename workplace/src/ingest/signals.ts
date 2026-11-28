// FILE: workplace/src/ingest/signals.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Единая воронка входных сигналов из любых каналов.
//   SCOPE: нормализация, дедуп по (канал, внешний id), запись события.
//   DEPENDS: src/db.ts
//   LINKS: docs/spec.md §5.1
// END_MODULE_CONTRACT

import { createHash } from 'node:crypto'
import type { Db } from '../db.ts'
import { logEvent } from '../db.ts'

export type Channel = 'meeting' | 'mail' | 'telegram' | 'jira' | 'manual' | 'calendar'

export interface SourceSignal {
  channel: Channel
  externalId: string
  tenantId: string
  author: string
  subject: string
  body: string
  receivedAt: string | null
  meta?: Record<string, unknown>
}

export function signalId(signal: Pick<SourceSignal, 'channel' | 'externalId'>): string {
  return `${signal.channel}:${createHash('sha1').update(signal.externalId).digest('hex').slice(0, 16)}`
}

export function ensureSignalTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS source_signal (
    id          TEXT PRIMARY KEY,
    tenant_id   TEXT NOT NULL,
    channel     TEXT NOT NULL,
    external_id TEXT NOT NULL,
    author      TEXT,
    subject     TEXT,
    body        TEXT,
    received_at TEXT,
    meta        TEXT,
    created_at  TEXT NOT NULL,
    UNIQUE (channel, external_id)
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS source_signal_tenant ON source_signal(tenant_id, channel)')
}

export interface StoredSignal extends SourceSignal {
  id: string
  isNew: boolean
}

export function storeSignal(db: Db, signal: SourceSignal): StoredSignal {
  ensureSignalTable(db)
  const id = signalId(signal)
  const exists = db.prepare('SELECT 1 FROM source_signal WHERE id = ?').get(id)
  db.prepare(
    `INSERT OR IGNORE INTO source_signal(id, tenant_id, channel, external_id, author, subject, body, received_at, meta, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    signal.tenantId,
    signal.channel,
    signal.externalId,
    signal.author,
    signal.subject,
    signal.body,
    signal.receivedAt,
    signal.meta ? JSON.stringify(signal.meta) : null,
    new Date().toISOString(),
  )
  const isNew = !exists
  if (isNew) logEvent(db, 'signal.stored', { type: 'signal', id }, { channel: signal.channel })
  return { ...signal, id, isNew }
}

export function pendingSignals(db: Db, tenantId: string, channel?: Channel, limit = 100): StoredSignal[] {
  ensureSignalTable(db)
  const rows = db.prepare(
    `SELECT * FROM source_signal s WHERE s.tenant_id = ? AND (? IS NULL OR s.channel = ?)
       AND NOT EXISTS (SELECT 1 FROM triage_decision d WHERE d.signal_id = s.id)
     ORDER BY s.received_at DESC LIMIT ?`,
  ).all(tenantId, channel ?? null, channel ?? null, limit) as Record<string, string>[]
  return rows.map((r) => ({
    id: r.id,
    tenantId: r.tenant_id,
    channel: r.channel as Channel,
    externalId: r.external_id,
    author: r.author,
    subject: r.subject,
    body: r.body,
    receivedAt: r.received_at,
    meta: r.meta ? JSON.parse(r.meta) : undefined,
    isNew: false,
  }))
}
