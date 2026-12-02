// FILE: workplace/src/tasks/from-protocol.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Публикация утверждённого протокола: задачи, черновик письма, события.
//   SCOPE: идемпотентное создание задач по протоколу, черновик письма в outbox.
//   DEPENDS: src/db.ts, src/agent/tasks/protocol.ts
//   LINKS: docs/spec.md §6.3, docs/implementation-plan.md (P2)
// END_MODULE_CONTRACT

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Db } from '../db.ts'
import { logEvent } from '../db.ts'
import { emit } from '../core/telemetry.ts'
import { ensureTaskModel } from '../core/task-model.ts'
import type { Protocol } from '../agent/tasks/protocol.ts'
import { DION_ROOM_URL } from '../core/dion.ts'

function ensureProtocolEvents(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS protocol_event (
    id          TEXT PRIMARY KEY,
    protocol_id TEXT NOT NULL,
    ews_id      TEXT,
    subject     TEXT NOT NULL,
    start_at    TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'created',
    created_at  TEXT NOT NULL
  )`)
}

function ensureOutbox(db: Db): void {  db.exec(`CREATE TABLE IF NOT EXISTS outbox (
    id         TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    kind       TEXT NOT NULL,
    subject    TEXT,
    body       TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'draft',
    created_at TEXT NOT NULL,
    UNIQUE (kind, subject)
  )`)
}

export interface ApplyProtocolResult {
  protocolId: string
  tasksCreated: number
  tasksSkipped: number
  eventsCreated: number
  eventIds: string[]
  outboxId: string | null
  mailed: boolean
  mailError?: string
  notified: number
  notifyError?: string
}

export interface ApplyDeps {
  createEvent?: (input: { subject: string; start: string; end: string; body: string; location?: string; attendees?: string[] }) => Promise<unknown>
  sendMail?: (input: { to: string; subject: string; body: string; attachments?: { filename: string; contentBase64: string; contentType?: string }[] }) => Promise<unknown>
}

function addMinutes(localIso: string, minutes: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(localIso)
  if (!match) return localIso
  const date = new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:00Z`)
  date.setUTCMinutes(date.getUTCMinutes() + minutes)
  return date.toISOString().slice(0, 16)
}

function protocolPdfAttachment(protocol: Protocol, protocolId: string): { filename: string; contentBase64: string; contentType: string } | undefined {
  try {
    const dir = mkdtempSync(join(tmpdir(), 'protocol-pdf-'))
    const jsonPath = join(dir, 'protocol.json')
    const pdfPath = join(dir, 'protocol.pdf')
    writeFileSync(jsonPath, JSON.stringify(protocol), 'utf8')
    execFileSync('python3', ['vendor/protocol_pdf.py', jsonPath, pdfPath], { cwd: process.cwd(), encoding: 'utf8', timeout: 60_000 })
    return {
      filename: `protocol-${protocolId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40)}.pdf`,
      contentBase64: readFileSync(pdfPath).toString('base64'),
      contentType: 'application/pdf',
    }
  } catch {
    return undefined
  }
}

export async function applyProtocol(db: Db, protocolId: string, tenantId: string, deps: ApplyDeps = {}): Promise<ApplyProtocolResult> {
  const row = db.prepare('SELECT id, meeting_id, payload, status FROM protocol WHERE id = ?').get(protocolId) as
    | { id: string; meeting_id: string; payload: string; status: string }
    | undefined
  if (!row) throw new Error(`протокол не найден: ${protocolId}`)

  const protocol = JSON.parse(row.payload) as Protocol
  ensureTaskModel(db)
  ensureOutbox(db)
  ensureProtocolEvents(db)

  let created = 0
  let skipped = 0
  let eventsCreated = 0
  const calendarErrors: string[] = []
  const now = new Date().toISOString()

  db.transaction(() => {
    protocol.tasks.forEach((task, index) => {
      const existing = db.prepare(
        'SELECT 1 FROM task WHERE source_protocol_id = ? AND source_index = ?',
      ).get(protocolId, index)
      if (existing) {
        skipped++
        return
      }
      const id = `task:${createHash('sha1').update(`${protocolId}:${index}`).digest('hex').slice(0, 16)}`
      db.prepare(
        `INSERT INTO task(id, tenant_id, title, description, status, priority, kind, executor, assignee_name, due, source_protocol_id, source_index, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'todo', 'normal', 'meeting', 'human', ?, ?, ?, ?, ?, ?)`,
      ).run(id, tenantId, task.title, task.quote, task.assignee ?? null, task.due ?? null, protocolId, index, now, now)
      created++
    })

    db.prepare("UPDATE protocol SET status = 'approved' WHERE id = ?").run(protocolId)
  })()

  const subject = `Протокол встречи ${row.meeting_id.slice(0, 8)}`
  const body = [
    protocol.summary,
    '',
    'Решения:',
    ...protocol.decisions.map((d) => `- ${d.text}`),
    '',
    'Задачи:',
    ...protocol.tasks.map((t) => `- ${t.title}${t.assignee ? ` (${t.assignee})` : ''}`),
  ].join('\n')

  const outboxId = `outbox:${createHash('sha1').update(`${tenantId}:${subject}`).digest('hex').slice(0, 16)}`
  db.prepare(
    `INSERT INTO outbox(id, tenant_id, kind, subject, body, status, created_at)
     VALUES (?, ?, 'protocol_mail', ?, ?, 'draft', ?)
     ON CONFLICT(kind, subject) DO UPDATE SET body = excluded.body`,
  ).run(outboxId, tenantId, subject, body, now)

  // Сценарий 5: после утверждения протокол уходит в Outlook (если включена автоотправка)
  let mailed = false
  let mailError: string | undefined
  let autoSendSetting = false
  try {
    autoSendSetting = (db.prepare("SELECT value FROM app_setting WHERE key = 'protocol_mail_autosend'").get() as
      | { value: string }
      | undefined)?.value === '1'
  } catch {
    autoSendSetting = false
  }
  const sendMail = deps.sendMail ?? (process.env.PROTOCOL_MAIL_AUTOSEND === '1' || autoSendSetting
    ? async (input: { to: string; subject: string; body: string }) => {
        const { MailClient } = await import('../connectors/mail.ts')
        return new MailClient().sendMail(input)
      }
    : null)
  // Кому: участники встречи из протокола, иначе явный адрес или владелец.
  let participants: string[] = []
  try {
    const meeting = db.prepare('SELECT participants_json FROM meeting WHERE id = ?').get(row.meeting_id) as
      | { participants_json: string | null }
      | undefined
    const parsed = JSON.parse(meeting?.participants_json ?? '[]') as ({ email?: string; name?: string } | string)[]
    for (const item of parsed) {
      const direct = typeof item === 'string' ? '' : (item.email ?? '')
      const name = typeof item === 'string' ? item : (item.name ?? '')
      if (name) {
        const person = db.prepare('SELECT email FROM person WHERE name = ?').get(name) as { email: string } | undefined
        if (person?.email?.includes('@')) { participants.push(person.email); continue }
      }
      if (direct.includes('@')) participants.push(direct)
    }
  } catch {
    participants = []
  }
  const explicitTo = process.env.PROTOCOL_MAIL_TO ?? ''
  const recipients = participants.length
    ? [...new Set(participants)].join(', ')
    : explicitTo || (process.env.OUTBOX_TO ?? 'ivan.kotelnikov@develonica.ru')
  if (sendMail) {
    try {
      const attachment = protocolPdfAttachment(protocol, protocolId)
      await sendMail({ to: recipients, subject, body, ...(attachment ? { attachments: [attachment] } : {}) })
      db.prepare("UPDATE outbox SET status = 'sent' WHERE id = ?").run(outboxId)
      mailed = true
      emit(db, { type: 'protocol.mail_sent', entityType: 'protocol', entityId: protocolId, actor: 'agent', payload: { to: recipients } })
      logEvent(db, 'protocol.mail_sent', { type: 'protocol', id: protocolId }, { to: recipients })
    } catch (e) {
      mailError = e instanceof Error ? e.message : String(e)
      logEvent(db, 'protocol.mail_failed', { type: 'protocol', id: protocolId }, { error: mailError })
    }
  }

  // Встречи из протокола → календарь (сценарий 5: «ставит задачи и встречи»)
  const meetings = (protocol.meetings ?? []).filter((m) => m.when && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(m.when)))
  const alreadyApplied = row.status === 'approved'
  const creator = deps.createEvent ?? (async (input: { subject: string; start: string; end: string; body: string; location?: string; attendees?: string[] }) => {
    const { createEvent } = await import('../connectors/yandex.ts')
    return createEvent({
      summary: input.subject,
      start: input.start,
      end: input.end,
      description: input.body,
      location: input.location || DION_ROOM_URL,
    })
  })

  const createdEventIds: string[] = []
  if (meetings.length > 0 && !alreadyApplied) {
    for (const meeting of meetings) {
      const start = String(meeting.when).slice(0, 16)
      const end = addMinutes(start, Number(meeting.durationMin) > 0 ? Number(meeting.durationMin) : 30)
      const location = String(meeting.location ?? '')
      const accessCode = String(meeting.accessCode ?? '')
      const body = [meeting.quote, `Подключиться: ${location || DION_ROOM_URL}`, accessCode ? `Код доступа: ${accessCode}` : ''].filter(Boolean).join('\n')
      const attendees = Array.isArray(meeting.participants) ? meeting.participants.filter((x: unknown) => typeof x === 'string' && String(x).includes('@')) : []
      let createdEvent: { id?: string; uid?: string } | undefined
      try {
        createdEvent = (await creator({ subject: meeting.title, start, end, body, location: location || DION_ROOM_URL, attendees })) as { id?: string; uid?: string } | undefined
        eventsCreated++
        if (createdEvent?.id) createdEventIds.push(createdEvent.id)
        emit(db, { type: 'protocol.event_created', entityType: 'protocol', entityId: protocolId, actor: 'agent', payload: { title: meeting.title, start, id: createdEvent?.id } })
        logEvent(db, 'protocol.event_created', { type: 'protocol', id: protocolId }, { title: meeting.title, start, id: createdEvent?.id })
      } catch (e) {
        calendarErrors.push(e instanceof Error ? e.message : String(e))
        logEvent(db, 'protocol.event_failed', { type: 'protocol', id: protocolId }, { title: meeting.title, start, error: e instanceof Error ? e.message : String(e) })
      }
      // Local Workplace event is created even if Yandex is temporarily unavailable.
      try {
        db.prepare(
          `INSERT OR REPLACE INTO protocol_event(id, protocol_id, ews_id, subject, start_at, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'created', ?)`,
        ).run(`${protocolId}:${start}`, protocolId, createdEvent?.id ?? null, meeting.title, start, now)
        db.prepare(
          `INSERT OR REPLACE INTO calendar_event(id, tenant_id, uid, summary, start_at, end_at, categories, organizer, attendees, recurring, link, imported_at)
           VALUES (?, ?, ?, ?, ?, ?, 'protocol', ?, ?, 0, ?, ?)`,
        ).run(
          `cal:${protocolId}:${start}`, tenantId, createdEvent?.uid ?? createdEvent?.id ?? null, meeting.title,
          new Date(`${start}:00+03:00`).toISOString(), new Date(`${end}:00+03:00`).toISOString(),
          'Руководитель', attendees.join(', '), DION_ROOM_URL, now,
        )
      } catch (e) {
        calendarErrors.push(e instanceof Error ? e.message : String(e))
      }
    }
  }

  logEvent(db, 'protocol.applied', { type: 'protocol', id: protocolId }, { created, skipped, eventsCreated })

  let confluence: { pageId: string; url: string; title: string; created: boolean } | null = null
  try {
    const { publishProtocolToConfluence } = await import('../connectors/confluence.ts')
    confluence = await publishProtocolToConfluence(db, protocolId, tenantId)
    logEvent(db, 'protocol.confluence_published', { type: 'protocol', id: protocolId }, { pageId: confluence.pageId, url: confluence.url })
  } catch (e) {
    logEvent(db, 'protocol.confluence_failed', { type: 'protocol', id: protocolId }, { error: e instanceof Error ? e.message : String(e) })
  }

  let notified = 0
  let notifyError: string | undefined
  if (sendMail && confluence?.url) {
    // Письма подчинённым, на которых назначены задачи или встречи.
    const owner = (db.prepare("SELECT name FROM person WHERE id = 'p01'").get() as { name: string } | undefined)?.name
      ?? process.env.DEMO_OWNER_NAME ?? 'Иван Петров'
    const byName = new Map<string, { name: string; email: string; tasks: typeof protocol.tasks; meetings: typeof protocol.meetings }>()
    const add = (name: string | null | undefined, kind: 'task' | 'meeting', item: (typeof protocol.tasks)[number] | (typeof protocol.meetings)[number]) => {
      const clean = String(name ?? '').trim()
      if (!clean || clean === owner) return
      const person = db.prepare('SELECT name, email FROM person WHERE name = ?').get(clean) as { name: string; email: string | null } | undefined
      if (!person?.email?.includes('@')) return
      const entry = byName.get(person.name) ?? { name: person.name, email: person.email, tasks: [], meetings: [] }
      if (kind === 'task') entry.tasks.push(item as (typeof protocol.tasks)[number])
      else entry.meetings.push(item as (typeof protocol.meetings)[number])
      byName.set(person.name, entry)
    }
    for (const task of protocol.tasks) add(task.assignee, 'task', task)
    for (const meeting of protocol.meetings) for (const participant of meeting.participants ?? []) add(participant, 'meeting', meeting)
    for (const entry of byName.values()) {
      try {
        await sendMail({
          to: entry.email,
          subject: 'Протокол встречи: задачи и встречи',
          body: [
            `${entry.name}, по итогам встречи на вас назначены:`,
            '',
            ...entry.tasks.map((t) => `• Задача: ${t.title}${t.due ? ` — срок ${t.due}` : ''}`),
            ...entry.meetings.map((m) => `• Встреча: ${m.title}${m.when ? ` — ${m.when}` : ''}`),
            '',
            `Протокол: ${confluence.url}`,
          ].join('\n'),
        })
        notified++
      } catch (e) {
        notifyError = e instanceof Error ? e.message : String(e)
      }
    }
  }
  return { protocolId, tasksCreated: created, tasksSkipped: skipped, eventsCreated, eventIds: createdEventIds, outboxId, mailed, mailError, notified, notifyError, confluence }
}



