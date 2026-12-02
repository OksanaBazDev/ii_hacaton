import type { Db } from '../db.ts'
import { sendMail as yandexSendMail } from '../connectors/yandex.ts'

export interface DebtorTask {
  id: string
  title: string
  due: string
  daysOverdue: number
}

export interface Debtor {
  key: string
  personId: string | null
  name: string
  email: string | null
  maxDays: number
  tasks: DebtorTask[]
  notifiedAt: string | null
}

export interface DebtorNotifyResult {
  sent: number
  skipped: number
  failed: number
  debtors: Debtor[]
}

type MailSender = (input: { to: string | string[]; subject: string; body: string }) => unknown

function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00+03:00`)
  d.setDate(d.getDate() + days)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(d)
}

function dayDiff(from: string, to: string): number {
  const a = new Date(`${from}T00:00:00Z`).getTime()
  const b = new Date(`${to}T00:00:00Z`).getTime()
  return Math.max(1, Math.round((a - b) / 86_400_000))
}

export function ensureDebtorTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS debtor_notice (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    debtor_key TEXT NOT NULL,
    name TEXT NOT NULL,
    email TEXT,
    notice_date TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    tasks_count INTEGER NOT NULL DEFAULT 0,
    max_days INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'sent',
    error TEXT,
    UNIQUE (tenant_id, debtor_key, notice_date)
  )`)
}

/** Overdue strictly more than 3 days; open tasks only; owner is not a debtor. */
export function listDebtors(db: Db, tenantId: string, date: string, ownerName?: string): Debtor[] {
  ensureDebtorTable(db)
  const threshold = shiftDate(date, -3)
  const owner = ownerName
    ?? (db.prepare("SELECT name FROM person WHERE id = 'p01'").get() as { name: string } | undefined)?.name
    ?? process.env.DEMO_OWNER_NAME
    ?? 'Иван Петров'
  const people = db.prepare('SELECT id, name, email FROM person').all() as { id: string; name: string; email: string | null }[]
  const byId = new Map(people.map((p) => [p.id, p]))
  const byName = new Map(people.map((p) => [p.name.toLowerCase(), p]))
  const tasks = db.prepare(
    `SELECT id, title, due, assignee, assignee_name FROM task
     WHERE tenant_id = ? AND due IS NOT NULL AND status NOT IN ('done','cancelled')
     ORDER BY due`,
  ).all(tenantId) as { id: string; title: string; due: string; assignee: string | null; assignee_name: string | null }[]

  const groups = new Map<string, Debtor>()
  for (const task of tasks) {
    const due = String(task.due).slice(0, 10)
    if (!due || due >= threshold) continue
    const person = (task.assignee ? byId.get(task.assignee) : undefined)
      ?? (task.assignee_name ? byName.get(task.assignee_name.toLowerCase()) : undefined)
    const name = person?.name ?? task.assignee_name ?? 'Без исполнителя'
    if (name === owner) continue
    const key = person?.id ?? `name:${name.toLowerCase()}`
    const debtor = groups.get(key) ?? {
      key,
      personId: person?.id ?? null,
      name,
      email: person?.email ?? null,
      maxDays: 0,
      tasks: [],
      notifiedAt: null,
    }
    const days = dayDiff(date, due)
    debtor.maxDays = Math.max(debtor.maxDays, days)
    debtor.tasks.push({ id: task.id, title: task.title, due, daysOverdue: days })
    groups.set(key, debtor)
  }

  const notices = db.prepare(
    `SELECT debtor_key, sent_at FROM debtor_notice
     WHERE tenant_id = ? AND notice_date = ? AND status = 'sent'`,
  ).all(tenantId, date) as { debtor_key: string; sent_at: string }[]
  const noticeByKey = new Map(notices.map((n) => [n.debtor_key, n.sent_at]))
  for (const debtor of groups.values()) debtor.notifiedAt = noticeByKey.get(debtor.key) ?? null
  return [...groups.values()].sort((a, b) => b.maxDays - a.maxDays || a.name.localeCompare(b.name))
}

export function renderDebtorEmail(debtor: Debtor): string {
  return [
    `${debtor.name}, у вас есть просроченные задачи более чем на 3 дня.`,
    '',
    ...debtor.tasks.map((t) => `• ${t.title} — срок ${t.due.slice(8, 10)}.${t.due.slice(5, 7)}, просрочка ${t.daysOverdue} дн.`),
    '',
    'Просьба закрыть задачи или сообщить новый срок руководителю.',
  ].join('\n')
}

export async function notifyDebtors(
  db: Db,
  tenantId: string,
  date: string,
  sender: MailSender = yandexSendMail,
): Promise<DebtorNotifyResult> {
  ensureDebtorTable(db)
  const debtors = listDebtors(db, tenantId, date)
  let sent = 0
  let skipped = 0
  let failed = 0
  for (const debtor of debtors) {
    if (!debtor.email) { skipped++; continue }
    const existing = db.prepare(
      "SELECT id FROM debtor_notice WHERE tenant_id = ? AND debtor_key = ? AND notice_date = ? AND status = 'sent'",
    ).get(tenantId, debtor.key, date)
    if (existing) { skipped++; continue }
    try {
      sender({
        to: debtor.email,
        subject: `Просроченные задачи: ${debtor.tasks.length}`,
        body: renderDebtorEmail(debtor),
      })
      const id = `debtor:${tenantId}:${debtor.key}:${date}`
      db.prepare(`INSERT OR REPLACE INTO debtor_notice
        (id, tenant_id, debtor_key, name, email, notice_date, sent_at, tasks_count, max_days, status, error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', NULL)`,
      ).run(id, tenantId, debtor.key, debtor.name, debtor.email, date, new Date().toISOString(), debtor.tasks.length, debtor.maxDays)
      sent++
    } catch (e) {
      failed++
      const id = `debtor:${tenantId}:${debtor.key}:${date}`
      db.prepare(`INSERT OR REPLACE INTO debtor_notice
        (id, tenant_id, debtor_key, name, email, notice_date, sent_at, tasks_count, max_days, status, error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?)`,
      ).run(id, tenantId, debtor.key, debtor.name, debtor.email, date, new Date().toISOString(), debtor.tasks.length, debtor.maxDays, e instanceof Error ? e.message : String(e))
    }
  }
  return { sent, skipped, failed, debtors }
}
