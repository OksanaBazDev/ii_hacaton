import type { Db } from '../db.ts'
import { sendMail as yandexSendMail } from '../connectors/yandex.ts'
import { createEvent as createYandexEvent } from '../connectors/yandex.ts'
import { createMeetingFromEmail, parseMeetingFromEmail } from './email-meeting.ts'
import { DION_ROOM_URL, DION_ACCESS_CODE } from './dion.ts'

export interface AutoAction {
  decisionId: string
  kind: 'ignore' | 'summary' | 'task' | 'meeting'
  subject: string
  detail: string
}

export interface AutoRunResult {
  ignored: number
  summarized: number
  tasks: number
  meetings: number
  skipped: number
  errors: string[]
  actions: AutoAction[]
}

const NEWSLETTER = /(рассылк|дайджест|вебинар|unsubscribe|отписаться)/iu
const REQUEST = /(прошу|просим|нужно|нужен|необходимо|подготовь|собери|проверь|сделай|согласуй|проведи|назначь)/iu
const DUE = /(до\s+\d|срок|дедлайн|к\s+\d)/iu
const SENSITIVE = /(скидк|бюджет|оплат|счет|счёт|договор|цен[аы]|стоимост|марж|закупк|оффер|найм|увольн|отпуск|зарплат|кандидат|претензи|жалоб|суд|юрид|публичн|интервью|конференц)/iu
const INTERNAL_DEFAULT = 'company.example,develonica.ru'

function ensureLog(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS auto_action_log (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    decision_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    subject TEXT,
    detail TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (tenant_id, decision_id)
  )`)
}

function authorEmail(author: string | null): string {
  const raw = String(author ?? '')
  const match = /<([^>]+)>/.exec(raw)
  return (match?.[1] ?? raw).trim().toLowerCase()
}

function isInternal(author: string | null): boolean {
  const email = authorEmail(author)
  const at = email.lastIndexOf('@')
  if (at < 0) return false
  const domain = email.slice(at + 1)
  const allowed = (process.env.INTERNAL_DOMAINS ?? INTERNAL_DEFAULT).split(',').map((d) => d.trim().toLowerCase()).filter(Boolean)
  return allowed.some((d) => domain === d || domain.endsWith(`.${d}`))
}

function parseDue(text: string): string | null {
  const date = /(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?/u.exec(text)
  if (!date) return null
  const year = date[3] ? Number(date[3]) : Number(new Date().toISOString().slice(0, 4))
  return `${year < 100 ? year + 2000 : year}-${String(Number(date[2])).padStart(2, '0')}-${String(Number(date[1])).padStart(2, '0')}`
}

function findPerson(db: Db, value: string | null): { id: string; name: string; email: string | null } | null {
  const key = String(value ?? '').trim()
  if (!key) return null
  return (db.prepare('SELECT id, name, email FROM person WHERE id = ? OR name = ? LIMIT 1').get(key, key) as
    | { id: string; name: string; email: string | null }
    | undefined) ?? null
}

function logAction(db: Db, tenantId: string, decisionId: string, kind: AutoAction['kind'], subject: string, detail: string): void {
  ensureLog(db)
  db.prepare(`INSERT OR IGNORE INTO auto_action_log
    (id, tenant_id, decision_id, kind, subject, detail, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(`auto:${tenantId}:${decisionId}`, tenantId, decisionId, kind, subject, detail, new Date().toISOString())
}

function alreadyDone(db: Db, tenantId: string, decisionId: string): boolean {
  ensureLog(db)
  return Boolean(db.prepare('SELECT 1 FROM auto_action_log WHERE tenant_id = ? AND decision_id = ?').get(tenantId, decisionId))
}

/**
 * Safe autopilot:
 * - ignore newsletters;
 * - put informational mail into the summary;
 * - create a task only for an internal, explicit assignment to a known employee;
 * - create a meeting only for an internal calendar request with an explicit date/time.
 *
 * Money, HR, legal, external commitments and public statements never reach this path.
 */
export async function runSafeAutopilot(
  db: Db,
  tenantId: string,
  sender: (input: { to: string; subject: string; body: string }) => unknown = yandexSendMail,
  eventCreator: (input: { summary: string; start: string; end: string; description?: string; location?: string }) => Promise<unknown> = createYandexEvent,
): Promise<AutoRunResult> {
  ensureLog(db)
  const result: AutoRunResult = { ignored: 0, summarized: 0, tasks: 0, meetings: 0, skipped: 0, errors: [], actions: [] }
  const rows = db.prepare(
    `SELECT d.id, d.action, d.assignee, d.reason, d.sensitive, s.author, s.subject, s.body, s.received_at, s.meta
       FROM triage_decision d JOIN source_signal s ON s.id = d.signal_id
      WHERE d.tenant_id = ? AND d.status = 'proposed'
      ORDER BY s.received_at ASC`,
  ).all(tenantId) as {
    id: string; action: string; assignee: string | null; reason: string; sensitive: number;
    author: string | null; subject: string | null; body: string | null; received_at: string | null; meta: string | null
  }[]

  for (const row of rows) {
    if (alreadyDone(db, tenantId, row.id)) { result.skipped++; continue }
    const text = `${row.subject ?? ''}\n${row.body ?? ''}`
    const internal = isInternal(row.author)
    let category = ''
    try { category = String((JSON.parse(row.meta ?? '{}') as { category?: string }).category ?? '') } catch {}

    if (row.action === 'игнорировать' && (category === 'рассылка' || NEWSLETTER.test(text))) {
      db.prepare("UPDATE triage_decision SET status = 'approved' WHERE id = ?").run(row.id)
      logAction(db, tenantId, row.id, 'ignore', row.subject ?? '', 'рассылка проигнорирована')
      result.ignored++
      result.actions.push({ decisionId: row.id, kind: 'ignore', subject: row.subject ?? '', detail: 'рассылка' })
      continue
    }

    if (row.action === 'в_сводку') {
      db.prepare("UPDATE triage_decision SET status = 'approved' WHERE id = ?").run(row.id)
      logAction(db, tenantId, row.id, 'summary', row.subject ?? '', 'добавлено в сводку')
      result.summarized++
      result.actions.push({ decisionId: row.id, kind: 'summary', subject: row.subject ?? '', detail: 'сводка' })
      continue
    }

    if (row.action === 'делегировать' && row.sensitive === 0 && internal && row.assignee
      && REQUEST.test(text) && DUE.test(text) && !SENSITIVE.test(text)) {
      const person = findPerson(db, row.assignee)
      if (!person) { result.skipped++; continue }
      try {
        const id = `task:auto:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
        const now = new Date().toISOString()
        db.prepare(`INSERT INTO task(id, tenant_id, title, description, status, priority, kind, executor, assignee, assignee_name, due, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'todo', 'normal', 'meeting', 'human', ?, ?, ?, ?, ?)`)
          .run(id, tenantId, row.subject ?? 'Задача из письма', `${row.reason}\n\ntriage:${row.id}`, person.id, person.name, parseDue(text), now, now)
        db.prepare("UPDATE triage_decision SET status = 'approved' WHERE id = ?").run(row.id)
        if (person.email) {
          try {
            await sender({
              to: person.email,
              subject: `Новая задача: ${row.subject ?? ''}`,
              body: `${person.name}, вам назначена задача.\n\n${row.subject ?? ''}\n\nСрок: ${parseDue(text) ?? 'уточняется'}\n\nПисьмо разобрано автоматически.`,
            })
          } catch (e) {
            result.errors.push(e instanceof Error ? e.message : String(e))
          }
        }
        logAction(db, tenantId, row.id, 'task', row.subject ?? '', `${person.name}: ${parseDue(text) ?? 'без срока'}`)
        result.tasks++
        result.actions.push({ decisionId: row.id, kind: 'task', subject: row.subject ?? '', detail: person.name })
      } catch (e) {
        result.errors.push(e instanceof Error ? e.message : String(e))
      }
      continue
    }

    if (row.action === 'авто' && category === 'календарь' && internal
      && parseMeetingFromEmail(text, row.received_at)) {
      try {
        const meeting = createMeetingFromEmail(db, row.id, tenantId)
        if (!meeting) { result.skipped++; continue }
        try {
          await eventCreator({
            summary: meeting.title,
            start: meeting.start,
            end: meeting.end,
            description: `Встреча создана автопилотом\nПодключиться: ${DION_ROOM_URL}\nКод доступа: ${DION_ACCESS_CODE}`,
            location: DION_ROOM_URL,
          })
        } catch (e) {
          result.errors.push(e instanceof Error ? e.message : String(e))
        }
        db.prepare("UPDATE triage_decision SET status = 'approved' WHERE id = ?").run(row.id)
        logAction(db, tenantId, row.id, 'meeting', row.subject ?? '', meeting.title)
        result.meetings++
        result.actions.push({ decisionId: row.id, kind: 'meeting', subject: row.subject ?? '', detail: meeting.title })
      } catch (e) {
        result.errors.push(e instanceof Error ? e.message : String(e))
      }
      continue
    }

    result.skipped++
  }
  return result
}
