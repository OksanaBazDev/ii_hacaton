// FILE: workplace/src/core/hooks.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Хуки: правила «если атрибуты задачи такие — сделать действие».
//   SCOPE: загрузка правил, применение к снимку задачи, причины срабатывания.
//   DEPENDS: src/db.ts
//   LINKS: docs/spec.md §5.6, docs/implementation-plan.md (A3)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'

export interface HookWhen {
  kind?: string
  executor?: string
  tenantId?: string
  titleContains?: string
  priority?: string
}

export interface HookThen {
  status?: string
  priority?: string
  executor?: string
  kind?: string
  requireApproval?: boolean
}

export interface HookRule {
  id: string
  name: string
  when: HookWhen
  then: HookThen
  enabled?: boolean
}

export interface TaskSnapshot {
  kind: string
  executor: string
  tenantId: string
  title: string
  priority: string
  status?: string
}

export interface HookOutcome {
  patch: Partial<TaskSnapshot>
  requireApproval: boolean
  fired: string[]
}

function matches(when: HookWhen, task: TaskSnapshot): boolean {
  if (when.kind && when.kind !== task.kind) return false
  if (when.executor && when.executor !== task.executor) return false
  if (when.tenantId && when.tenantId !== task.tenantId) return false
  if (when.priority && when.priority !== task.priority) return false
  if (when.titleContains && !task.title.toLowerCase().includes(when.titleContains.toLowerCase())) return false
  return true
}

export function applyHooks(rules: HookRule[], task: TaskSnapshot): HookOutcome {
  const patch: Partial<TaskSnapshot> = {}
  const fired: string[] = []
  let requireApproval = false
  let current = { ...task }

  for (const rule of rules) {
    if (rule.enabled === false) continue
    if (!matches(rule.when, current)) continue
    fired.push(rule.id)
    if (rule.then.status) patch.status = rule.then.status as never
    if (rule.then.priority) {
      patch.priority = rule.then.priority as never
      current = { ...current, priority: rule.then.priority }
    }
    if (rule.then.executor) {
      patch.executor = rule.then.executor as never
      current = { ...current, executor: rule.then.executor }
    }
    if (rule.then.kind) {
      patch.kind = rule.then.kind as never
      current = { ...current, kind: rule.then.kind }
    }
    if (rule.then.requireApproval) requireApproval = true
  }
  return { patch, requireApproval, fired }
}

export function ensureHooksTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS hook (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    when_json TEXT NOT NULL,
    then_json TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  )`)
}

export function loadHooks(db: Db): HookRule[] {
  ensureHooksTable(db)
  const rows = db.prepare('SELECT * FROM hook ORDER BY id').all() as {
    id: string; name: string; when_json: string; then_json: string; enabled: number
  }[]
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    when: JSON.parse(r.when_json) as HookWhen,
    then: JSON.parse(r.then_json) as HookThen,
    enabled: r.enabled === 1,
  }))
}

export function addHook(db: Db, rule: HookRule): void {
  ensureHooksTable(db)
  db.prepare(
    `INSERT INTO hook(id, name, when_json, then_json, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, when_json = excluded.when_json,
       then_json = excluded.then_json, enabled = excluded.enabled`,
  ).run(rule.id, rule.name, JSON.stringify(rule.when), JSON.stringify(rule.then), rule.enabled === false ? 0 : 1, new Date().toISOString())
}

export function seedDefaultHooks(db: Db): void {
  addHook(db, {
    id: 'control-needs-review',
    name: 'Задача на контроль требует проверки',
    when: { kind: 'control' },
    then: { status: 'review', requireApproval: true },
  })
  addHook(db, {
    id: 'agent-high-priority',
    name: 'Агентская задача с высоким приоритетом — на контроль',
    when: { executor: 'agent', priority: 'high' },
    then: { requireApproval: true },
  })
}
