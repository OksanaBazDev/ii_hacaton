import type { Db } from '../db.ts'
import type { TelegramClient } from '../connectors/telegram.ts'
import type { Protocol } from '../agent/tasks/protocol.ts'
import { applyProtocol } from '../tasks/from-protocol.ts'
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

type ItemType = 'd' | 't'
interface ApprovalRow { protocol_id: string; item_type: string; item_index: number; status: string }

function shortId(protocolId: string): string {
  return protocolId.replace(/^protocol:/, '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 20)
}

function ensureTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS protocol_item_approval (
    protocol_id TEXT NOT NULL,
    item_type  TEXT NOT NULL,
    item_index INTEGER NOT NULL,
    status     TEXT NOT NULL DEFAULT 'proposed',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (protocol_id, item_type, item_index)
  )`)
}

function esc(value: unknown): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function loadProtocol(db: Db, protocolId: string): { summary: string; payload: string; meeting_id: string; status: string; protocol_no: number | null } | undefined {
  return db.prepare('SELECT summary, payload, meeting_id, status, protocol_no FROM protocol WHERE id = ?').get(protocolId) as
    | { summary: string; payload: string; meeting_id: string; status: string; protocol_no: number | null }
    | undefined
}

function itemRows(protocolId: string, statuses: Map<string, string>, decisionCount: number, taskCount: number): { inline_keyboard: { text: string; callback_data: string }[][] } {
  const short = shortId(protocolId)
  const rows: { text: string; callback_data: string }[][] = []
  const add = (type: ItemType, count: number, start: number) => {
    for (let i = 0; i < count; i++) {
      const key = `${type}:${i}`
      const status = statuses.get(key) ?? 'proposed'
      const number = start + i + 1
      const row = [
        { text: `✅ ${number}`, callback_data: `pi:${short}:${type}:${i}:1` },
        { text: `❌ ${number}`, callback_data: `pi:${short}:${type}:${i}:0` },
      ]
      if (status !== 'proposed') {
        row.push({ text: `↩️ ${number}`, callback_data: `pi:${short}:${type}:${i}:r` })
      }
      rows.push(row)
    }
  }
  add('d', decisionCount, 0)
  add('t', taskCount, decisionCount)
  return { inline_keyboard: rows }
}

function shortSummary(summary: string): string {
  const clean = String(summary ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const target = Math.max(1, Math.ceil(clean.length / 2))
  const sentences = clean.split(/(?<=[.!?])\s+/).filter(Boolean)
  let out = sentences.slice(0, Math.max(1, Math.ceil(sentences.length / 2))).join(' ')
  if (out.length > target) out = clean.slice(0, target).trim() + '…'
  return out.slice(0, 350)
}

function cardText(protocol: Protocol, summary: string, meetingId: string, meetingTitle: string, startedAt: string | null, protocolNo: number | null): string {
  const decisions = (protocol.decisions ?? []).slice(0, 10)
  const tasks = (protocol.tasks ?? []).slice(0, 10)
  const when = startedAt
    ? new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Moscow' }).format(new Date(startedAt))
    : meetingId.slice(0, 8)
  return [
    `<b>Протокол № ${protocolNo ?? '—'} · ${esc(when)}</b>`,
    meetingTitle ? `<i>${esc(meetingTitle)}</i>` : '',
    `<b>Кратко:</b> ${esc(shortSummary(summary))}`,
    '',
    '<b>Решения:</b>',
    ...decisions.map((d, i) => `${i + 1}. ${esc(d.text)}`),
    decisions.length ? '' : 'нет',
    '<b>Задачи:</b>',
    ...tasks.map((t, i) => `${decisions.length + i + 1}. ${esc(t.title)}${t.assignee ? ` — ${esc(t.assignee)}` : ''}`),
  ].join('\n').slice(0, 3900)
}

async function applyApproved(db: Db, client: TelegramClient, protocolId: string, tenantId: string, chatId: string | number, messageId: number): Promise<void> {
  ensureTable(db)
  const row = loadProtocol(db, protocolId)
  if (!row) throw new Error('протокол не найден')
  if (row.status === 'approved') {
    await client.editMessageText(chatId, messageId, 'Протокол уже утверждён.')
    return
  }
  const approvals = db.prepare('SELECT item_type, item_index, status FROM protocol_item_approval WHERE protocol_id = ?').all(protocolId) as ApprovalRow[]
  if (approvals.some((a) => a.status === 'proposed')) return
  const approvedD = new Set(approvals.filter((a) => a.item_type === 'd' && a.status === 'approved').map((a) => a.item_index))
  const approvedT = new Set(approvals.filter((a) => a.item_type === 't' && a.status === 'approved').map((a) => a.item_index))
  if (approvedD.size === 0 && approvedT.size === 0) {
    await client.editMessageText(chatId, messageId, 'Все решения и задачи отклонены. Протокол не применялся.')
    await client.editMessageReplyMarkup(chatId, messageId, { inline_keyboard: [] }).catch(() => {})
    return
  }
  const protocol = JSON.parse(row.payload) as Protocol
  const filtered: Protocol = {
    ...protocol,
    decisions: (protocol.decisions ?? []).filter((_, i) => approvedD.has(i)),
    tasks: (protocol.tasks ?? []).filter((_, i) => approvedT.has(i)),
  }
  db.prepare('UPDATE protocol SET payload = ? WHERE id = ?').run(JSON.stringify(filtered), protocolId)
  const yandex = await import('../connectors/yandex.ts')
  const applied = await applyProtocol(db, protocolId, tenantId, {
    sendMail: async (input) => yandex.sendMail({ to: input.to, subject: input.subject, body: input.body }),
    createEvent: async (input) => yandex.createEvent({ summary: input.subject, start: input.start, end: input.end, description: input.body }),
  })
  const lines = [
    'Протокол утверждён',
    `Задач создано: ${applied.tasksCreated}, пропущено: ${applied.tasksSkipped}`,
    applied.mailed ? 'Письмо отправлено' : 'Письмо сохранено черновиком',
    applied.eventsCreated ? `Встреч создано: ${applied.eventsCreated}` : '',
    applied.confluence?.url ? `Confluence: ${applied.confluence.url}` : '',
  ].filter(Boolean)
  await client.editMessageText(chatId, messageId, lines.join('\n'))
  await client.editMessageReplyMarkup(chatId, messageId, { inline_keyboard: [] }).catch(() => {})
}

export async function sendProtocolApproval(
  db: Db,
  client: TelegramClient,
  opts: { protocolId: string; chatId: string | number },
): Promise<{ messageId: number }> {
  ensureTable(db)
  const row = loadProtocol(db, opts.protocolId)
  if (!row) throw new Error(`протокол не найден: ${opts.protocolId}`)
  const protocol = JSON.parse(row.payload) as Protocol
  const decisions = (protocol.decisions ?? []).slice(0, 10)
  const tasks = (protocol.tasks ?? []).slice(0, 10)
  for (let i = 0; i < decisions.length; i++) {
    db.prepare("INSERT OR IGNORE INTO protocol_item_approval(protocol_id,item_type,item_index,status,updated_at) VALUES (?, 'd', ?, 'proposed', ?)")
      .run(opts.protocolId, i, new Date().toISOString())
  }
  for (let i = 0; i < tasks.length; i++) {
    db.prepare("INSERT OR IGNORE INTO protocol_item_approval(protocol_id,item_type,item_index,status,updated_at) VALUES (?, 't', ?, 'proposed', ?)")
      .run(opts.protocolId, i, new Date().toISOString())
  }
  const statuses = new Map<string, string>()
  for (const a of db.prepare('SELECT item_type, item_index, status FROM protocol_item_approval WHERE protocol_id = ?').all(opts.protocolId) as ApprovalRow[]) {
    statuses.set(`${a.item_type}:${a.item_index}`, a.status)
  }
  const keyboard = itemRows(opts.protocolId, statuses, decisions.length, tasks.length)
  if (decisions.length + tasks.length > 0) {
    keyboard.inline_keyboard.push([{ text: '✅ Утвердить всё', callback_data: `protoall:${shortId(opts.protocolId)}` }])
  }
  const meeting = db.prepare('SELECT title, started_at FROM meeting WHERE id = ?').get(row.meeting_id) as { title: string; started_at: string } | undefined
  const text = cardText(protocol, row.summary ?? '', row.meeting_id, meeting?.title ?? '', meeting?.started_at ?? null, row.protocol_no)
  const sent = await client.sendMessage(opts.chatId, text, { parseMode: 'HTML', replyMarkup: keyboard })
  try {
    const safe = opts.protocolId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const jsonPath = `/tmp/protocol-${safe}.json`
    const pdfPath = `/tmp/protocol-${safe}.pdf`
    writeFileSync(jsonPath, JSON.stringify({ title: text.split('\n')[0].replace(/<[^>]+>/g, ''), summary: row.summary, decisions: protocol.decisions ?? [], tasks: protocol.tasks ?? [], meetings: protocol.meetings ?? [] }), 'utf8')
    execFileSync('python3', ['vendor/protocol_pdf.py', jsonPath, pdfPath], { cwd: process.cwd(), encoding: 'utf8', timeout: 60_000 })
    await client.sendDocumentBuffer(opts.chatId, readFileSync(pdfPath), `protocol-${safe}.pdf`, { caption: 'Полный текст протокола' })
  } catch (e) {
    console.warn('protocol pdf:', e instanceof Error ? e.message : String(e))
  }
  return { messageId: sent.message_id }
}

export async function handleProtocolItemCallback(
  db: Db,
  client: TelegramClient,
  opts: { data: string; chatId: string | number; messageId: number; tenantId: string },
): Promise<boolean> {
  if (!opts.data.startsWith('pi:')) return false
  const [, short, type, index, action] = opts.data.split(':')
  const protocolId = `protocol:${short}`
  const idx = Number(index)
  const status = action === 'r' ? 'proposed' : action === '1' ? 'approved' : 'rejected'
  ensureTable(db)
  db.prepare(`INSERT INTO protocol_item_approval(protocol_id,item_type,item_index,status,updated_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(protocol_id,item_type,item_index) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at`)
    .run(protocolId, type, idx, status, new Date().toISOString())
  const approvals = db.prepare('SELECT item_type, item_index, status FROM protocol_item_approval WHERE protocol_id = ?').all(protocolId) as ApprovalRow[]
  const pending = approvals.some((a) => a.status === 'proposed')
  if (!pending) {
    await applyApproved(db, client, protocolId, opts.tenantId, opts.chatId, opts.messageId)
  } else {
    const statuses = new Map(approvals.map((a) => [`${a.item_type}:${a.item_index}`, a.status]))
    const row = loadProtocol(db, protocolId)
    const payload = row ? JSON.parse(row.payload) as Protocol : { decisions: [], tasks: [] } as Protocol
    await client.editMessageReplyMarkup(opts.chatId, opts.messageId,
      itemRows(protocolId, statuses, payload.decisions?.length ?? 0, payload.tasks?.length ?? 0)).catch(() => {})
  }
  return true
}

export async function handleProtocolApproveAll(
  db: Db,
  client: TelegramClient,
  opts: { short: string; chatId: string | number; messageId: number; tenantId: string },
): Promise<void> {
  const protocolId = `protocol:${opts.short}`
  ensureTable(db)
  db.prepare("UPDATE protocol_item_approval SET status = 'approved', updated_at = ? WHERE protocol_id = ?")
    .run(new Date().toISOString(), protocolId)
  await applyApproved(db, client, protocolId, opts.tenantId, opts.chatId, opts.messageId)
}
