// FILE: workplace/src/core/followups.ts
// VERSION: 1.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Вопросы сотрудникам по задачам протокола: статус, готово, изменение формулировки.
//   SCOPE: protocol_followup/task_event, вопросы, ответы, черновик новой формулировки, согласование.
//   DEPENDS: src/db.ts
//   LINKS: src/api/telegram.ts, src/server.ts
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'

export interface FollowupRow {
  id: string
  protocol_id: string
  task_id: string
  tenant_id: string
  assignee: string | null
  role: string | null
  question: string
  question_type: string
  status: string
  answer: string | null
  draft_text: string | null
  due: string | null
  depends_on: string | null
  chat_id: string | null
  manager_message_id: number | null
  asked_at: string
  answered_at: string | null
}

export function ensureFollowupTables(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS protocol_followup (
    id          TEXT PRIMARY KEY,
    protocol_id TEXT NOT NULL,
    task_id     TEXT NOT NULL,
    tenant_id   TEXT NOT NULL,
    assignee    TEXT,
    role        TEXT,
    question    TEXT NOT NULL,
    question_type TEXT NOT NULL DEFAULT 'status',
    status      TEXT NOT NULL DEFAULT 'open',
    answer      TEXT,
    draft_text  TEXT,
    due         TEXT,
    depends_on  TEXT,
    chat_id     TEXT,
    manager_message_id INTEGER,
    asked_at    TEXT NOT NULL,
    answered_at TEXT
  )`)
  for (const ddl of [
    'ALTER TABLE protocol_followup ADD COLUMN role TEXT',
    "ALTER TABLE protocol_followup ADD COLUMN question_type TEXT NOT NULL DEFAULT 'status'",
    'ALTER TABLE protocol_followup ADD COLUMN draft_text TEXT',
    'ALTER TABLE protocol_followup ADD COLUMN due TEXT',
    'ALTER TABLE protocol_followup ADD COLUMN depends_on TEXT',
    'ALTER TABLE protocol_followup ADD COLUMN chat_id TEXT',
    'ALTER TABLE protocol_followup ADD COLUMN manager_message_id INTEGER',
    'ALTER TABLE task ADD COLUMN role TEXT',
    'ALTER TABLE task ADD COLUMN depends_on TEXT',
    'ALTER TABLE task ADD COLUMN parallel_group TEXT',
  ]) {
    try { db.exec(ddl) } catch {}
  }
  db.exec(`CREATE TABLE IF NOT EXISTS task_event (
    id         TEXT PRIMARY KEY,
    task_id    TEXT NOT NULL,
    type       TEXT NOT NULL,
    old_value  TEXT,
    new_value  TEXT,
    actor      TEXT,
    created_at TEXT NOT NULL
  )`)
}

function roleFor(post: string | null): string | null {
  const value = post ?? ''
  if (/Аналитик/i.test(value)) return 'аналитика'
  if (/digital|маркет/i.test(value)) return 'BDM'
  if (/e-commerce|ecommerce/i.test(value)) return 'CJM'
  if (/Руководитель направления/i.test(value)) return 'руководителя'
  if (/клиентск/i.test(value)) return 'клиентского сервиса'
  if (/ИТ|IT/i.test(value)) return 'ИТ'
  return null
}

export function createFollowupsForProtocol(db: Db, protocolId: string, tenantId: string): FollowupRow[] {
  ensureFollowupTables(db)
  const tasks = db.prepare(
    `SELECT t.id, t.title, t.assignee_name, t.due, t.depends_on, t.role, p.post
     FROM task t LEFT JOIN person p ON p.name = t.assignee_name
     WHERE t.source_protocol_id = ? AND t.tenant_id = ? ORDER BY t.source_index`,
  ).all(protocolId, tenantId) as {
    id: string; title: string; assignee_name: string | null; due: string | null; depends_on: string | null; role: string | null; post: string | null
  }[]
  const now = new Date().toISOString()
  for (const task of tasks) {
    const id = `fu:${task.id}`
    const role = task.role ?? roleFor(task.post)
    const question = `Статус задачи: ${task.title}. Что по ней?`
    db.prepare(
      `INSERT INTO protocol_followup(id, protocol_id, task_id, tenant_id, assignee, role, question, question_type, status, due, depends_on, asked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'status', 'open', ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET role = excluded.role, due = excluded.due, depends_on = excluded.depends_on`,
    ).run(id, protocolId, task.id, tenantId, task.assignee_name, role, question, task.due, task.depends_on, now)
  }
  return db.prepare('SELECT * FROM protocol_followup WHERE protocol_id = ? ORDER BY rowid').all(protocolId) as FollowupRow[]
}

export function answerFollowup(db: Db, followupId: string, status: 'in_progress' | 'done'): { followup: FollowupRow; taskStatus: string } | null {
  ensureFollowupTables(db)
  const followup = db.prepare('SELECT * FROM protocol_followup WHERE id = ?').get(followupId) as FollowupRow | undefined
  if (!followup) return null
  const task = db.prepare('SELECT id, title, status FROM task WHERE id = ?').get(followup.task_id) as { id: string; title: string; status: string } | undefined
  const now = new Date().toISOString()
  const nextTaskStatus = status === 'done' ? 'done' : 'in_progress'
  db.transaction(() => {
    db.prepare('UPDATE protocol_followup SET status = ?, answer = ?, answered_at = ? WHERE id = ?').run(status, status, now, followupId)
    if (task) {
      db.prepare('UPDATE task SET status = ?, updated_at = ?, closed_at = ? WHERE id = ?')
        .run(nextTaskStatus, now, nextTaskStatus === 'done' ? now : null, task.id)
      db.prepare(
        `INSERT INTO task_event(id, task_id, type, old_value, new_value, actor, created_at)
         VALUES (?, ?, 'followup', ?, ?, ?, ?)`,
      ).run(`ev:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, task.id, task.status, nextTaskStatus, followup.assignee ?? 'employee', now)
    }
  })()
  return { followup: { ...followup, status, answer: status, answered_at: now }, taskStatus: nextTaskStatus }
}

export function dependencyDone(db: Db, taskId: string): boolean {
  const row = db.prepare('SELECT depends_on FROM task WHERE id = ?').get(taskId) as { depends_on: string | null } | undefined
  if (!row?.depends_on) return true
  const dep = db.prepare('SELECT status FROM task WHERE id = ?').get(row.depends_on) as { status: string } | undefined
  return dep?.status === 'done'
}

export function unblockDependents(db: Db, doneTaskId: string): FollowupRow[] {
  ensureFollowupTables(db)
  const rows = db.prepare(
    `SELECT f.* FROM protocol_followup f JOIN task t ON t.id = f.task_id
     WHERE t.depends_on = ? AND f.status = 'blocked'`,
  ).all(doneTaskId) as FollowupRow[]
  const opened: FollowupRow[] = []
  for (const row of rows) {
    if (!dependencyDone(db, row.task_id)) continue
    db.prepare("UPDATE protocol_followup SET status = 'open' WHERE id = ?").run(row.id)
    opened.push({ ...row, status: 'open' })
  }
  return opened
}

export function answerResolved(db: Db, followupId: string, resolved: boolean): { followup: FollowupRow; taskStatus: string } | null {
  ensureFollowupTables(db)
  const row = db.prepare('SELECT * FROM protocol_followup WHERE id = ?').get(followupId) as FollowupRow | undefined
  if (!row) return null
  const task = db.prepare('SELECT id, title, status FROM task WHERE id = ?').get(row.task_id) as { id: string; title: string; status: string } | undefined
  if (!task) return null
  const now = new Date().toISOString()
  const next = resolved ? 'done' : 'in_progress'
  db.transaction(() => {
    db.prepare("UPDATE protocol_followup SET status = ?, answer = ?, answered_at = ? WHERE id = ?")
      .run(resolved ? 'closed' : 'in_progress', resolved ? 'resolved' : 'still_in_progress', now, followupId)
    db.prepare('UPDATE task SET status = ?, updated_at = ?, closed_at = ? WHERE id = ?')
      .run(next, now, resolved ? now : null, task.id)
    db.prepare(
      `INSERT INTO task_event(id, task_id, type, old_value, new_value, actor, created_at)
       VALUES (?, ?, 'resolved', ?, ?, ?, ?)`,
    ).run(`ev:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, task.id, task.status, next, row.assignee ?? 'employee', now)
  })()
  return { followup: { ...row, status: resolved ? 'closed' : 'in_progress' }, taskStatus: next }
}

export function summaryForProtocol(db: Db, protocolId: string, tenantId: string): string {
  ensureFollowupTables(db)
  const rows = db.prepare(
    `SELECT f.task_id, f.status, f.role, f.assignee, f.draft_text, t.title, t.status AS task_status, t.due
     FROM protocol_followup f JOIN task t ON t.id = f.task_id
     WHERE f.protocol_id = ? AND f.tenant_id = ? ORDER BY t.source_index`,
  ).all(protocolId, tenantId) as { task_id: string; status: string; role: string | null; assignee: string | null; draft_text: string | null; title: string; task_status: string; due: string | null }[]
  const today = process.env.DEMO_TODAY || new Date().toISOString().slice(0, 10)
  const count = (pred: (r: typeof rows[number]) => boolean) => rows.filter(pred).length
  const done = count((r) => r.task_status === 'done')
  const inProgress = count((r) => r.task_status === 'in_progress')
  const blocked = count((r) => r.status === 'blocked')
  const pending = count((r) => r.status === 'open' || r.status === 'sent')
  const changes = count((r) => r.status === 'change_pending')
  const overdue = rows.filter((r) => r.task_status !== 'done' && r.due && r.due.slice(0, 10) < today)
  const lines = [
    `Протокол «Вендоры и продвижение»: ${rows.length} задач`,
    `Готово: ${done}`,
    `В работе: ${inProgress}`,
    `Ждут: ${blocked}`,
    `Вопросы отправлены: ${pending}`,
    `Ждут согласования: ${changes}`,
    `Просрочено: ${overdue.length}`,
    ...overdue.map((r) => `• ${r.assignee ?? r.role ?? 'без исполнителя'}: ${r.title} — до ${r.due?.slice(8, 10)}.${r.due?.slice(5, 7)}`),
  ]
  return lines.join('\n')
}

export function beginWordingChange(db: Db, followupId: string, chatId: string): FollowupRow | null {
  ensureFollowupTables(db)
  const row = db.prepare('SELECT * FROM protocol_followup WHERE id = ?').get(followupId) as FollowupRow | undefined
  if (!row) return null
  db.prepare("UPDATE protocol_followup SET status = 'awaiting_text', chat_id = ? WHERE id = ?").run(chatId, followupId)
  return { ...row, status: 'awaiting_text', chat_id: chatId }
}

export function pendingWording(db: Db, chatId: string): FollowupRow | null {
  ensureFollowupTables(db)
  return (db.prepare("SELECT * FROM protocol_followup WHERE chat_id = ? AND status = 'awaiting_text' ORDER BY asked_at DESC LIMIT 1").get(chatId) as FollowupRow | undefined) ?? null
}

export function saveWordingDraft(db: Db, followupId: string, text: string): FollowupRow | null {
  ensureFollowupTables(db)
  const row = db.prepare('SELECT * FROM protocol_followup WHERE id = ?').get(followupId) as FollowupRow | undefined
  if (!row) return null
  db.prepare("UPDATE protocol_followup SET status = 'change_pending', draft_text = ? WHERE id = ?").run(text, followupId)
  return { ...row, status: 'change_pending', draft_text: text }
}

export function decideWording(db: Db, followupId: string, approve: boolean): { followup: FollowupRow; taskTitle: string } | null {
  ensureFollowupTables(db)
  const row = db.prepare('SELECT * FROM protocol_followup WHERE id = ?').get(followupId) as FollowupRow | undefined
  if (!row) return null
  const task = db.prepare('SELECT id, title FROM task WHERE id = ?').get(row.task_id) as { id: string; title: string } | undefined
  if (!task) return null
  const now = new Date().toISOString()
  db.transaction(() => {
    db.prepare("UPDATE protocol_followup SET status = ?, answer = ?, answered_at = ? WHERE id = ?")
      .run(approve ? 'approved' : 'rejected', approve ? 'approved' : 'rejected', now, followupId)
    if (approve && row.draft_text) {
      db.prepare('UPDATE task SET title = ?, updated_at = ? WHERE id = ?').run(row.draft_text, now, task.id)
    }
    db.prepare(
      `INSERT INTO task_event(id, task_id, type, old_value, new_value, actor, created_at)
       VALUES (?, ?, 'wording', ?, ?, 'manager', ?)`,
    ).run(`ev:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, task.id, task.title, approve ? row.draft_text : task.title, now)
  })()
  return { followup: { ...row, status: approve ? 'approved' : 'rejected' }, taskTitle: approve ? (row.draft_text ?? task.title) : task.title }
}
