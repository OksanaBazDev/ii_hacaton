// FILE: workplace/src/identity.ts
// VERSION: 0.2.0
// START_MODULE_CONTRACT
//   PURPOSE: Разрешает человека по идентичностям и сливает дубли.
//   SCOPE: реестр видов идентичностей, нормализация значений, слияние записей.
//   DEPENDS: src/db.ts
//   LINKS: workplace-model.md §5
// END_MODULE_CONTRACT

import type { Db } from './db.ts'

export interface IdentityKind {
  kind: string
  title: string
  scope: 'global' | 'tenant'
  priority: number
  normalizer: string | null
}

const SEED: [string, string, 'global' | 'tenant', number, string][] = [
  ['email', 'Почта', 'global', 10, 'email'],
  ['vk', 'Ключ ВКС', 'tenant', 20, 'text'],
  ['telegram', 'Telegram', 'global', 25, 'handle'],
  ['phone', 'Телефон', 'global', 30, 'phone'],
  ['jira', 'Jira', 'global', 35, 'handle'],
  ['gitlab', 'GitLab / GitHub', 'global', 36, 'handle'],
  ['matrix', 'Matrix', 'global', 40, 'handle'],
  ['mattermost', 'Mattermost', 'tenant', 45, 'handle'],
  ['slack', 'Slack', 'global', 46, 'handle'],
  ['teams', 'Teams', 'tenant', 47, 'handle'],
  ['whatsapp', 'WhatsApp', 'global', 48, 'phone'],
  ['linkedin', 'LinkedIn', 'global', 60, 'handle'],
  ['name', 'Имя в ВКС', 'tenant', 90, 'text'],
]

export function seedIdentityKinds(db: Db): void {  const stmt = db.prepare(
    `INSERT OR IGNORE INTO identity_kind(kind, title, scope, priority, normalizer) VALUES (?, ?, ?, ?, ?)`,
  )
  for (const [kind, title, scope, priority, normalizer] of SEED) {
    stmt.run(kind, title, scope, priority, normalizer)
  }
}

export interface NewKind {
  kind: string
  title: string
  scope?: 'global' | 'tenant'
  priority?: number
  normalizer?: string
}

export function addIdentityKind(db: Db, input: NewKind): IdentityKind {
  const kind = input.kind.trim().toLowerCase()
  if (!/^[a-z][a-z0-9_-]{1,31}$/.test(kind)) {
    throw new Error('код вида: латиница, цифры, _ и -, начинается с буквы, 2–32 символа')
  }
  if (!input.title?.trim()) throw new Error('нужно название вида')

  db.prepare(
    `INSERT INTO identity_kind(kind, title, scope, priority, normalizer, enabled)
     VALUES (?, ?, ?, ?, ?, 1)
     ON CONFLICT(kind) DO UPDATE SET
       title = excluded.title,
       scope = excluded.scope,
       priority = excluded.priority,
       normalizer = excluded.normalizer,
       enabled = 1`,
  ).run(kind, input.title.trim(), input.scope ?? 'tenant', input.priority ?? 50, input.normalizer ?? 'handle')

  return db.prepare('SELECT kind, title, scope, priority, normalizer FROM identity_kind WHERE kind = ?')
    .get(kind) as IdentityKind
}

export function setKindEnabled(db: Db, kind: string, enabled: boolean): void {
  db.prepare('UPDATE identity_kind SET enabled = ? WHERE kind = ?').run(enabled ? 1 : 0, kind)
}

// Для коннекторов: найти человека по произвольной идентичности.
export function resolveByIdentity(
  db: Db,
  kind: string,
  value: string,
  tenantScope = '',
): string | undefined {
  const meta = db.prepare('SELECT scope FROM identity_kind WHERE kind = ?').get(kind) as
    | { scope: string }
    | undefined
  const scope = meta?.scope === 'global' ? '' : tenantScope
  return findByIdentity(db, kind, normalizeValue(kind, value, db), scope)
}

export function identityKinds(db: Db, onlyEnabled = true): IdentityKind[] {
  const rows = db.prepare(
    `SELECT kind, title, scope, priority, normalizer FROM identity_kind
     ${onlyEnabled ? 'WHERE enabled = 1' : ''} ORDER BY priority`,
  ).all() as IdentityKind[]
  return rows
}

export function normalizeValue(kind: string, value: string, db?: Db): string {
  const row = db
    ? (db.prepare('SELECT normalizer FROM identity_kind WHERE kind = ?').get(kind) as
      | { normalizer: string | null }
      | undefined)
    : undefined
  const mode = row?.normalizer ?? 'text'
  const v = value.trim()

  switch (mode) {
    case 'email':
      return v.toLowerCase()
    case 'handle':
      return v.toLowerCase().replace(/^@/, '').replace(/\/+$/, '')
    case 'phone':
      return v.replace(/[^\d+]/g, '')
    default:
      return v.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  }
}

export interface IdentityInput {
  email?: string
  displayName?: string
  vkKey?: string
  post?: string
  domain?: string
  tenantId: string
  source: string
}

function findByIdentity(db: Db, kind: string, value: string, scope: string): string | undefined {
  const row = db.prepare(
    'SELECT person_id FROM person_identity WHERE kind = ? AND value = ? AND tenant_scope = ?',
  ).get(kind, value, scope) as { person_id: string } | undefined
  return row?.person_id
}

export function addIdentity(
  db: Db,
  personId: string,
  kind: string,
  value: string,
  tenantScope: string,
  source: string,
): void {
  const normalized = normalizeValue(kind, value, db)
  if (!normalized) return
  db.prepare(
    `INSERT OR IGNORE INTO person_identity(person_id, kind, value, tenant_scope, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(personId, kind, normalized, tenantScope, source, new Date().toISOString())
}

// Порядок: виды идентичностей по приоритету (почта → ключ ВКС → телеграм → ... → имя).
export function resolvePerson(db: Db, input: IdentityInput): string {
  const candidates: { kind: string; value: string; scope: string }[] = []
  const kinds = identityKinds(db)
  const byKind = new Map(kinds.map((k) => [k.kind, k]))

  const push = (kind: string, value: string | undefined) => {
    const meta = byKind.get(kind)
    if (!meta || !value) return
    candidates.push({
      kind,
      value: normalizeValue(kind, value, db),
      scope: meta.scope === 'global' ? '' : input.tenantId,
    })
  }

  push('email', input.email)
  push('vk', input.vkKey)
  push('name', input.displayName)

  let personId: string | undefined
  for (const c of candidates) {
    if (!c.value) continue
    personId = findByIdentity(db, c.kind, c.value, c.scope)
    if (personId) break
  }

  if (!personId) {
    personId = (input.email ? normalizeValue('email', input.email, db) : undefined)
      ?? (input.vkKey ? `vk:${input.vkKey}` : `name:${input.tenantId}:${normalizeValue('name', input.displayName ?? 'unknown', db)}`)
    db.prepare('INSERT OR IGNORE INTO person(id, name) VALUES (?, ?)')
      .run(personId, input.displayName ?? input.email ?? 'неизвестно')
  }

  for (const c of candidates) {
    if (c.value) addIdentity(db, personId, c.kind, c.value, c.scope, input.source)
  }

  db.prepare(
    `UPDATE person SET
       name = COALESCE(NULLIF(?, ''), name),
       email = COALESCE(email, ?),
       post = COALESCE(post, ?),
       org_domain = COALESCE(org_domain, ?)
     WHERE id = ?`,
  ).run(input.displayName ?? '', input.email ?? null, input.post ?? null, input.domain ?? null, personId)

  return personId
}

export function mergePersons(db: Db, sourceId: string, targetId: string): void {
  if (sourceId === targetId) return
  db.transaction(() => {
    db.prepare('UPDATE segment SET person_id = ? WHERE person_id = ?').run(targetId, sourceId)
    db.prepare('UPDATE contact_event SET person_id = ? WHERE person_id = ?').run(targetId, sourceId)
    db.prepare(
      `INSERT OR IGNORE INTO person_role(person_id, tenant_id, role, since)
       SELECT ?, tenant_id, role, since FROM person_role WHERE person_id = ?`,
    ).run(targetId, sourceId)
    db.prepare('DELETE FROM person_role WHERE person_id = ?').run(sourceId)
    db.prepare('UPDATE person_identity SET person_id = ? WHERE person_id = ?').run(targetId, sourceId)
    db.prepare(
      `UPDATE person SET
         email = COALESCE(email, (SELECT email FROM person WHERE id = ?)),
         post = COALESCE(post, (SELECT post FROM person WHERE id = ?)),
         org_domain = COALESCE(org_domain, (SELECT org_domain FROM person WHERE id = ?))
       WHERE id = ?`,
    ).run(sourceId, sourceId, sourceId, targetId)
    db.prepare('DELETE FROM person WHERE id = ?').run(sourceId)
    db.prepare('INSERT INTO event(at, type, entity_type, entity_id, payload) VALUES (?, ?, ?, ?, ?)')
      .run(new Date().toISOString(), 'person.merged', 'person', targetId, JSON.stringify({ from: sourceId }))
  })()
}

// Кандидаты в дубли: одинаковое имя в разных тенантах или похожий local-part почты.
export function duplicateCandidates(db: Db): { a: string; b: string; reason: string }[] {
  const out: { a: string; b: string; reason: string }[] = []

  const names = db.prepare(
    `SELECT value, COUNT(DISTINCT person_id) AS n FROM person_identity
     WHERE kind = 'name' GROUP BY value HAVING n > 1`,
  ).all() as { value: string; n: number }[]

  for (const n of names) {
    const rows = db.prepare(
      "SELECT DISTINCT person_id FROM person_identity WHERE kind = 'name' AND value = ?",
    ).all(n.value) as { person_id: string }[]
    for (let i = 1; i < rows.length; i++) {
      out.push({ a: rows[0].person_id, b: rows[i].person_id, reason: `одно имя «${n.value}»` })
    }
  }

  const emails = db.prepare(
    "SELECT person_id, value FROM person_identity WHERE kind = 'email'",
  ).all() as { person_id: string; value: string }[]
  for (let i = 0; i < emails.length; i++) {
    for (let j = i + 1; j < emails.length; j++) {
      if (emails[i].person_id === emails[j].person_id) continue
      const a = emails[i].value.split('@')[0]
      const b = emails[j].value.split('@')[0]
      if (a.length >= 6 && b.length >= 6 && (a.includes(b) || b.includes(a))) {
        out.push({ a: emails[i].person_id, b: emails[j].person_id, reason: `похожие почты: ${a} / ${b}` })
      }
    }
  }
  return out
}
