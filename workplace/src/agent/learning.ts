// FILE: workplace/src/agent/learning.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Обучение на правках: сохранять исправления руководителя и подмешивать в промпт.
//   SCOPE: запись правок, выборка по тенанту и виду, сборка подсказки.
//   DEPENDS: src/db.ts
//   LINKS: docs/spec.md §6.4, docs/implementation-plan.md (A5)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { logEvent } from '../db.ts'

export interface Correction {
  id: string
  tenantId: string
  kind: string
  before: string
  after: string
  note?: string | null
}

export function ensureCorrectionTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS correction (
    id         TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    kind       TEXT NOT NULL,
    before     TEXT NOT NULL,
    after      TEXT NOT NULL,
    note       TEXT,
    created_at TEXT NOT NULL
  )`)
}

export function addCorrection(db: Db, input: Omit<Correction, 'id'> & { id?: string }): string {
  ensureCorrectionTable(db)
  const id = input.id ?? `corr:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const duplicate = db.prepare(
    'SELECT 1 FROM correction WHERE tenant_id = ? AND kind = ? AND before = ? AND after = ?',
  ).get(input.tenantId, input.kind, input.before, input.after)
  if (duplicate) return id
  db.prepare('INSERT INTO correction(id, tenant_id, kind, before, after, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, input.tenantId, input.kind, input.before, input.after, input.note ?? null, new Date().toISOString())
  logEvent(db, 'correction.added', { type: 'correction', id }, { kind: input.kind })
  return id
}

export function correctionsFor(db: Db, tenantId: string, kind: string, limit = 5): Correction[] {
  ensureCorrectionTable(db)
  return db.prepare(
    `SELECT id, tenant_id AS tenantId, kind, before, after, note FROM correction
     WHERE tenant_id = ? AND kind = ? ORDER BY created_at DESC LIMIT ?`,
  ).all(tenantId, kind, limit) as Correction[]
}

export function buildLearningHint(db: Db, tenantId: string, kind: string, limit = 5): string {
  const items = correctionsFor(db, tenantId, kind, limit)
  if (items.length === 0) return ''
  const lines = items.map((c) => `- было: «${c.before.slice(0, 120)}» → правильно: «${c.after.slice(0, 120)}»`)
  return `Руководитель раньше исправлял так (учитывай):\n${lines.join('\n')}`
}

// Постоянные указания, продиктованные руководителем (текст или голос в Telegram).
export interface Instruction {
  id: string
  text: string
  source: string
  created_at: string
}

function ensureInstructionTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS instruction (
    id         TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    text       TEXT NOT NULL,
    source     TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (tenant_id, text)
  )`)
}

export function addInstruction(db: Db, tenantId: string, text: string, source = 'telegram'): string {
  ensureInstructionTable(db)
  const clean = text.trim().slice(0, 1000)
  if (!clean) throw new Error('пустое указание')
  const id = `instr:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  db.prepare(
    'INSERT OR IGNORE INTO instruction(id, tenant_id, text, source, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(id, tenantId, clean, source, new Date().toISOString())
  const row = db.prepare('SELECT id FROM instruction WHERE tenant_id = ? AND text = ?').get(tenantId, clean) as { id: string }
  logEvent(db, 'instruction.added', { type: 'instruction', id: row.id }, { source })
  return row.id
}

export function listInstructions(db: Db, tenantId: string, limit = 50): Instruction[] {
  ensureInstructionTable(db)
  return db.prepare(
    'SELECT id, text, source, created_at FROM instruction WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?',
  ).all(tenantId, limit) as Instruction[]
}

export function deleteInstruction(db: Db, tenantId: string, id: string): void {
  ensureInstructionTable(db)
  db.prepare('DELETE FROM instruction WHERE id = ? AND tenant_id = ?').run(id, tenantId)
}

export function buildInstructionsHint(db: Db, tenantId: string, limit = 50): string {
  const items = listInstructions(db, tenantId, limit)
  if (items.length === 0) return ''
  return `Постоянные указания руководителя (обязательны):\n${items.map((i) => `- ${i.text}`).join('\n')}`
}
