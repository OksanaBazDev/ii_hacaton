// FILE: workplace/src/db.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Открывает SQLite-базу, подключает sqlite-vec и применяет схему.
//   SCOPE: pragma WAL/foreign_keys, загрузка расширения, идемпотентная миграция схемы.
//   DEPENDS: better-sqlite3, sqlite-vec, src/schema.sql
//   LINKS: workplace-model.md §6
// END_MODULE_CONTRACT

import Database from 'better-sqlite3'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { seedIdentityKinds } from './identity.ts'
import { seedConnectors } from './connectors.ts'

const require = createRequire(import.meta.url)
const sqliteVec = require('sqlite-vec') as { load: (db: unknown) => void }
const here = dirname(fileURLToPath(import.meta.url))

export type Db = Database.Database

export function openDb(path = process.env.WORKPLACE_DB ?? 'workplace.db'): Db {
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  sqliteVec.load(db)
  db.exec(readFileSync(join(here, 'schema.sql'), 'utf8'))
  migrate(db)
  return db
}

// Догоняющая миграция для баз, созданных до появления tenant_id.
function migrate(db: Db): void {
  const cols = db.prepare('PRAGMA table_info(meeting)').all() as { name: string }[]
  if (!cols.some((c) => c.name === 'tenant_id')) {
    db.exec('ALTER TABLE meeting ADD COLUMN tenant_id TEXT REFERENCES tenant(id)')
  }
  db.exec('CREATE INDEX IF NOT EXISTS meeting_tenant ON meeting(tenant_id)')
  // Гарантируем существование тенантов, на которые ссылаются проекты, иначе backfill упадёт по FK.
  db.exec(
    'INSERT OR IGNORE INTO tenant(id, name) SELECT DISTINCT tenant_id, tenant_id FROM project',
  )
  db.exec(
    `UPDATE meeting SET tenant_id = (SELECT tenant_id FROM project WHERE project.id = meeting.project_id)
     WHERE tenant_id IS NULL AND project_id IS NOT NULL`,
  )
  // Атрибуция встречи: откуда взялся тенант.
  const mcols = db.prepare('PRAGMA table_info(meeting)').all() as { name: string }[]
  if (!mcols.some((c) => c.name === 'attribution_source')) {
    db.exec('ALTER TABLE meeting ADD COLUMN attribution_source TEXT')
  }
  if (!mcols.some((c) => c.name === 'attribution_confidence')) {
    db.exec('ALTER TABLE meeting ADD COLUMN attribution_confidence REAL')
  }
  if (!mcols.some((c) => c.name === 'attribution_status')) {
    db.exec("ALTER TABLE meeting ADD COLUMN attribution_status TEXT NOT NULL DEFAULT 'auto'")
  }
  if (!mcols.some((c) => c.name === 'attribution_reason')) {
    db.exec('ALTER TABLE meeting ADD COLUMN attribution_reason TEXT')
  }
  if (!mcols.some((c) => c.name === 'suggestion_tenant')) {
    db.exec('ALTER TABLE meeting ADD COLUMN suggestion_tenant TEXT')
  }
  if (!mcols.some((c) => c.name === 'suggestion_reason')) {
    db.exec('ALTER TABLE meeting ADD COLUMN suggestion_reason TEXT')
  }
  if (!mcols.some((c) => c.name === 'participant_domains')) {
    db.exec('ALTER TABLE meeting ADD COLUMN participant_domains TEXT')
  }
  if (!mcols.some((c) => c.name === 'participants_json')) {
    db.exec('ALTER TABLE meeting ADD COLUMN participants_json TEXT')
  }
  const pcols = db.prepare('PRAGMA table_info(person)').all() as { name: string }[]
  for (const [col, type] of [['email', 'TEXT'], ['post', 'TEXT'], ['org_domain', 'TEXT']] as const) {
    if (!pcols.some((c) => c.name === col)) db.exec(`ALTER TABLE person ADD COLUMN ${col} ${type}`)
  }
  db.exec(`CREATE TABLE IF NOT EXISTS meeting_tenant_override (
    meeting_id TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    project_id TEXT,
    note       TEXT,
    created_at TEXT NOT NULL
  )`)
  seedIdentityKinds(db)
  db.exec(`CREATE TABLE IF NOT EXISTS connector (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, title TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
  )`)
  seedConnectors(db)

  // Задачи: база живёт у нас, наружу уходят копии.
  const tcols = db.prepare('PRAGMA table_info(task)').all() as { name: string }[]
  for (const [col, type, dflt] of [
    ['tenant_id', 'TEXT', null],
    ['description', 'TEXT', null],
    ['priority', 'TEXT', "'normal'"],
    ['created_at', 'TEXT', null],
    ['updated_at', 'TEXT', null],
    ['closed_at', 'TEXT', null],
  ] as const) {
    if (!tcols.some((c) => c.name === col)) {
      db.exec(`ALTER TABLE task ADD COLUMN ${col} ${type}${dflt ? ` DEFAULT ${dflt}` : ''}`)
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS task_tenant ON task(tenant_id, status)')
  db.exec(
    `UPDATE task SET tenant_id = (SELECT tenant_id FROM project WHERE project.id = task.project_id)
     WHERE tenant_id IS NULL AND project_id IS NOT NULL`,
  )
  db.exec(`CREATE TABLE IF NOT EXISTS external_link (
    entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, system TEXT NOT NULL,
    external_id TEXT NOT NULL, url TEXT, synced_at TEXT,
    PRIMARY KEY (entity_type, entity_id, system)
  )`)
}

export function tenantOfMeeting(db: Db, meetingId: string): string | null {
  const row = db.prepare('SELECT tenant_id FROM meeting WHERE id = ?').get(meetingId) as
    | { tenant_id: string | null }
    | undefined
  return row?.tenant_id ?? null
}

export function assertMeetingInTenant(db: Db, meetingId: string, tenantId: string): void {
  const actual = tenantOfMeeting(db, meetingId)
  if (actual !== tenantId) {
    throw new Error(`встреча ${meetingId} в тенанте ${actual ?? '—'}, а не ${tenantId}`)
  }
}

// Размерность вектора задаётся таблицей; при смене модели индекс пересоздаётся.
export function ensureVecDim(db: Db, dim: number): void {  const row = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'segment_vec'").get() as
    | { sql: string }
    | undefined
  const current = row?.sql?.match(/float\[(\d+)\]/)
  if (current && Number(current[1]) !== dim) {
    db.exec('DROP TABLE segment_vec')
    db.exec(`CREATE VIRTUAL TABLE segment_vec USING vec0(embedding float[${dim}])`)
    db.prepare("DELETE FROM meta WHERE key = 'embedder'").run()
  }
}

export function getMeta(db: Db, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined
  return row?.value
}

export function setMeta(db: Db, key: string, value: string): void {
  db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value)
}

export function logEvent(
  db: Db,
  type: string,
  entity?: { type: string; id: string },
  payload?: unknown,
): void {
  db.prepare('INSERT INTO event(at, type, entity_type, entity_id, payload) VALUES(?, ?, ?, ?, ?)')
    .run(new Date().toISOString(), type, entity?.type ?? null, entity?.id ?? null,
      payload === undefined ? null : JSON.stringify(payload))
}
