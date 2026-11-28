// FILE: workplace/src/agent/tasks/triage.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Разбор входящих писем: предохранитель правилами + суждение модели.
//   SCOPE: батчи сигналов, схема результата, переопределение чувствительных, запись решений.
//   DEPENDS: src/agent/run.ts, src/agent/policy.ts, src/agent/schemas.ts, src/ingest/signals.ts
//   LINKS: docs/spec.md §6.2, docs/implementation-plan.md (M3)
// END_MODULE_CONTRACT

import { createHash } from 'node:crypto'
import type { Db } from '../../db.ts'
import { logEvent } from '../../db.ts'
import { pendingSignals, type StoredSignal } from '../../ingest/signals.ts'
import { classifySensitive } from '../policy.ts'
import { decideTriage } from '../../core/triage-policy.ts'
import { canAutoApply, loadTriageAutonomy } from '../../core/triage-autonomy.ts'
import { loadProfileFile, profileToPrompt, type LeaderProfile } from '../../core/profile.ts'
import { addCorrection, buildLearningHint, buildInstructionsHint } from '../learning.ts'
import { TriageResultSchema, type TriageItem } from '../schemas.ts'
import { runAgent } from '../run.ts'

const SYSTEM = `Ты — ИИ-помощник руководителя. Разбери входящие письма.

Для каждого письма выбери действие:
- "спросить_руководителя" — деньги и бюджеты, кадры, обязательства клиентам, письма вышестоящего руководства, конфликты и репутация;
- "делегировать" — можно передать конкретному сотруднику (коммерческое предложение, жалоба, запрос доступа);
- "авто" — рутинное действие, которое можно сделать самому (подтвердить внутреннюю встречу, отклонить рассылку);
- "в_сводку" — отчёты, статусы, информационные письма: не отвечать, показать в сводке;
- "игнорировать" — рассылки, спам, нерелевантные приглашения.

Верни JSON: {"items":[{"id":"<id письма>","action":"...","assignee":"имя или null","reason":"кратко"}]}
Только JSON.`

function loadTenantProfile(db: Db, tenantId: string): LeaderProfile | undefined {
  try {
    const row = db.prepare("SELECT value FROM app_setting WHERE key = ?").get(`tenant_profile:${tenantId}`) as { value: string } | undefined
    if (!row?.value) return undefined
    return loadProfileFile(row.value)
  } catch {
    return undefined
  }
}

export function buildTriageInstructions(profile?: LeaderProfile, hint?: string): string {
  const base = profile ? `${SYSTEM}\n\nПРОФИЛЬ РУКОВОДИТЕЛЯ (учитывай цели и правила):\n${profileToPrompt(profile)}` : SYSTEM
  return hint ? `${base}\n\n${hint}` : base
}

export function overrideDecision(
  db: Db,
  input: { decisionId: string; tenantId: string; newAction: string; note?: string },
): { before: string; after: string } {
  const row = db.prepare('SELECT action, signal_id FROM triage_decision WHERE id = ?').get(input.decisionId) as
    | { action: string; signal_id: string }
    | undefined
  if (!row) throw new Error(`решение не найдено: ${input.decisionId}`)
  db.prepare("UPDATE triage_decision SET action = ?, status = 'approved', source = 'manual' WHERE id = ?")
    .run(input.newAction, input.decisionId)
  addCorrection(db, {
    tenantId: input.tenantId,
    kind: 'triage',
    before: row.action,
    after: input.newAction,
    note: input.note ?? null,
  })
  try {
    const signal = db.prepare('SELECT subject, author FROM source_signal WHERE id = ?').get(row.signal_id) as { subject: string | null; author: string | null } | undefined
    if (signal?.subject) addLearnedRule(db, { tenantId: input.tenantId, subject: signal.subject, author: signal.author, action: input.newAction, decisionId: input.decisionId })
  } catch {}
  return { before: row.action, after: input.newAction }
}

export interface TriageDecision {
  signalId: string
  action: string
  assignee: string | null
  reason: string
  sensitive: boolean
  ruleId: string | null
  source: 'guard' | 'model' | 'rule'
}

export interface TriageRunResult {
  signals: number
  decisions: TriageDecision[]
  guardOverrides: number
  batches: number
  usage: { inputTokens?: number; outputTokens?: number } | null
}

export function ensureTriageTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS triage_decision (
    id         TEXT PRIMARY KEY,
    signal_id  TEXT NOT NULL,
    tenant_id  TEXT NOT NULL,
    action     TEXT NOT NULL,
    assignee   TEXT,
    reason     TEXT,
    sensitive  INTEGER NOT NULL DEFAULT 0,
    rule_id    TEXT,
    source     TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'proposed',
    created_at TEXT NOT NULL,
    UNIQUE (signal_id)
  )`)
}

export function ensureLearnedRuleTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS learned_triage_rule (
    id         TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    subject    TEXT NOT NULL,
    author     TEXT,
    action     TEXT NOT NULL,
    decision_id TEXT,
    created_at TEXT NOT NULL
  )`)
}

export function addLearnedRule(db: Db, input: { tenantId: string; subject: string; author?: string | null; action: string; decisionId?: string }): string {
  ensureLearnedRuleTable(db)
  const subject = input.subject.trim().slice(0, 500)
  if (!subject) return ''
  const existing = db.prepare('SELECT id FROM learned_triage_rule WHERE tenant_id = ? AND subject = ? AND action = ?').get(input.tenantId, subject, input.action) as { id: string } | undefined
  if (existing) return existing.id
  const id = `learned:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  db.prepare('INSERT INTO learned_triage_rule(id, tenant_id, subject, author, action, decision_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, input.tenantId, subject, input.author ?? null, input.action, input.decisionId ?? null, new Date().toISOString())
  return id
}

function learnedFor(db: Db, tenantId: string, subject: string): { id: string; action: string } | null {
  ensureLearnedRuleTable(db)
  return (db.prepare('SELECT id, action FROM learned_triage_rule WHERE tenant_id = ? AND subject = ? ORDER BY created_at DESC LIMIT 1')
    .get(tenantId, subject) as { id: string; action: string } | undefined) ?? null
}

function decisionId(signalId: string): string {
  return `triage:${createHash('sha1').update(signalId).digest('hex').slice(0, 16)}`
}

function saveDecision(db: Db, tenantId: string, d: TriageDecision, status = 'proposed'): void {
  ensureTriageTable(db)
  db.prepare(
    `INSERT INTO triage_decision(id, signal_id, tenant_id, action, assignee, reason, sensitive, rule_id, source, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(signal_id) DO UPDATE SET
       action = excluded.action, assignee = excluded.assignee, reason = excluded.reason,
       sensitive = excluded.sensitive, rule_id = excluded.rule_id, source = excluded.source, status = excluded.status
     WHERE triage_decision.status = 'proposed' AND COALESCE(triage_decision.source, '') <> 'manual'`,
  ).run(
    decisionId(d.signalId), d.signalId, tenantId, d.action, d.assignee, d.reason,
    d.sensitive ? 1 : 0, d.ruleId, d.source, status, new Date().toISOString(),
  )
}

function guardFor(db: Db, signal: StoredSignal): TriageDecision | null {
  const learned = learnedFor(db, signal.tenantId, signal.subject ?? '')
  if (learned) {
    return {
      signalId: signal.id,
      action: learned.action,
      assignee: null,
      reason: 'правило руководителя: так исправлено в прошлый раз',
      sensitive: learned.action === 'спросить_руководителя',
      ruleId: learned.id,
      source: 'rule',
    }
  }
  const people = db.prepare('SELECT id, name, COALESCE(email, \'\') AS email, COALESCE(post, \'\') AS post FROM person').all() as { id: string; name: string; email: string; post: string }[]
  const leaderRow = db.prepare("SELECT name, COALESCE(email, '') AS email FROM person WHERE id = 'p01'").get() as { name: string; email: string } | undefined
  const rawAuthor = signal.author ?? ''
  const emailMatch = /<([^>]+)>/.exec(rawAuthor)
  const fromEmail = emailMatch?.[1] ?? rawAuthor
  const fromName = emailMatch ? rawAuthor.slice(0, emailMatch.index).trim() : rawAuthor
  const decision = decideTriage({
    subject: signal.subject ?? '',
    body: signal.body ?? '',
    fromName,
    fromEmail,
    people,
    leader: leaderRow ?? { name: 'Иван Петров', email: '' },
    receivedAt: signal.receivedAt ?? undefined,
  })
  return {
    signalId: signal.id,
    action: decision.action,
    assignee: decision.assignee?.name ?? null,
    reason: `${decision.reason} · ${decision.ruleId}`,
    sensitive: decision.action === 'спросить_руководителя',
    ruleId: decision.ruleId,
    source: 'rule',
  }
}

export async function triageSignals(
  db: Db,
  opts: { tenantId: string; batchSize?: number; limit?: number; profile?: LeaderProfile },
): Promise<TriageRunResult> {
  const signals = pendingSignals(db, opts.tenantId, 'mail', opts.limit ?? 50)
    const autonomy = loadTriageAutonomy(db)
  const hint = [buildLearningHint(db, opts.tenantId, 'triage'), buildInstructionsHint(db, opts.tenantId)]
    .filter(Boolean)
    .join('\n\n')
  const batchSize = opts.batchSize ?? 10
  const decisions: TriageDecision[] = []
  let guardOverrides = 0
  let batches = 0
  let inputTokens = 0
  let outputTokens = 0

  for (let i = 0; i < signals.length; i += batchSize) {
    const batch = signals.slice(i, i + batchSize)
    const guarded = new Map<string, TriageDecision>()
    const free: StoredSignal[] = []

    for (const signal of batch) {
      const decision = guardFor(db, signal)
      if (decision) {
        guarded.set(signal.id, decision)
        guardOverrides++
      } else {
        free.push(signal)
      }
    }

    const modelDecisions: TriageDecision[] = []
    if (free.length > 0) {
      const input = free
        .map((s) => `id=${s.id}\nот: ${s.author}\nтема: ${s.subject}\nтекст: ${(s.body ?? '').slice(0, 1500)}`)
        .join('\n---\n')
      const result = await runAgent({
        instructions: buildTriageInstructions(opts.profile ?? loadTenantProfile(db, opts.tenantId), hint),
        input,
        maxTurns: 1,
      })
      batches++
      const u = result.usage as { inputTokens?: number; outputTokens?: number } | undefined
      if (u) {
        inputTokens += u.inputTokens ?? 0
        outputTokens += u.outputTokens ?? 0
      }
      const raw = typeof result.output === 'string' ? result.output : ''
      const jsonText = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim()
      const validated = TriageResultSchema.safeParse(JSON.parse(jsonText))
      if (!validated.success) throw new Error(`triage: неверный JSON модели: ${validated.error.message.slice(0, 200)}`)
      const parsed = validated.data as { items?: TriageItem[] }
      for (const item of parsed?.items ?? []) {
        const signal = free.find((s) => s.id === item.id)
        if (!signal) continue
        modelDecisions.push({
          signalId: item.id,
          action: item.action,
          assignee: item.assignee ?? null,
          reason: item.reason,
          sensitive: false,
          ruleId: null,
          source: 'model',
        })
      }
    }

    const byId = new Map(modelDecisions.map((d) => [d.signalId, d]))
    for (const signal of batch) {
      const decision = guarded.get(signal.id) ?? byId.get(signal.id)
      if (!decision) continue
      const auto = decision.source === 'model' && canAutoApply(autonomy, decision.action)
      saveDecision(db, opts.tenantId, decision, auto ? 'approved' : 'proposed')
      decisions.push(decision)
    }
  }

  logEvent(db, 'triage.completed', { type: 'tenant', id: opts.tenantId }, {
    signals: signals.length, decisions: decisions.length, guardOverrides,
  })

  return {
    signals: signals.length,
    decisions,
    guardOverrides,
    batches,
    usage: inputTokens || outputTokens ? { inputTokens, outputTokens } : null,
  }
}
