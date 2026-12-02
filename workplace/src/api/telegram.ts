// FILE: workplace/src/api/telegram.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Дайджест в Telegram и обработка решений по кнопкам.
//   SCOPE: сборка дайджеста из triage_decision и плана дня, approve/reject, создание задач.
//   DEPENDS: src/agent/tasks/{digest,day-plan}.ts, src/connectors/telegram.ts, src/db.ts
//   LINKS: docs/implementation-plan.md (T2/T3)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { demoToday } from '../core/demo-date.ts'
import { prettyMeetingTitle } from '../core/titles.ts'
import { syncMailbox } from '../core/mail-sync.ts'
import { todaySnapshot, renderToday } from '../core/today.ts'
import { createMeetingFromEmail } from '../core/email-meeting.ts'
import { applyDayPlan } from '../core/plan-approval.ts'
import { DION_ROOM_URL, DION_ACCESS_CODE } from '../core/dion.ts'
import { createEvent as createYandexEvent, sendMail as sendYandexMail } from '../connectors/yandex.ts'
import { logEvent } from '../db.ts'
import { buildDigest, parseCallback } from '../agent/tasks/digest.ts'
import { parseDigestChoices, parseDigestState, renderDigestState, type DigestState } from '../agent/tasks/digest-state.ts'
import { readFileSync } from 'node:fs'
import { buildDayPlan, isProtectedEvent, protectedFromEvents, type PlanTask, type PlanEvent } from '../agent/tasks/day-plan.ts'
import { eventsForDay } from '../ingest/calendar-store.ts'
import { applyProtocol } from '../tasks/from-protocol.ts'
import { sendProtocolApproval, handleProtocolItemCallback, handleProtocolApproveAll } from './protocol-approval.ts'
import type { Protocol } from '../agent/tasks/protocol.ts'
import { chatWithAgent } from '../agent/chat.ts'
import { transcribeToText } from '../agent/voice.ts'
import { pauseNotifications, resumeNotifications } from '../core/notifications.ts'
import { createFollowupsForProtocol, answerFollowup, beginWordingChange, pendingWording, saveWordingDraft, decideWording, dependencyDone, unblockDependents, answerResolved, summaryForProtocol } from '../core/followups.ts'
import { basename } from 'node:path'
import { writeFileSync } from 'node:fs'
import type { TelegramClient } from '../connectors/telegram.ts'

export function ensureSettings(db: Db): void {
  db.exec('CREATE TABLE IF NOT EXISTS app_setting (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
}

export function getSetting(db: Db, key: string): string | undefined {
  ensureSettings(db)
  return (db.prepare('SELECT value FROM app_setting WHERE key = ?').get(key) as { value: string } | undefined)?.value
}

export function setSetting(db: Db, key: string, value: string): void {
  ensureSettings(db)
  db.prepare('INSERT INTO app_setting(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value)
}

interface DecisionRow {
  id: string
  action: string
  reason: string
  subject: string
  assignee?: string | null
  meta?: string | null
  category?: string | null
}

export function pendingDecisions(db: Db, tenantId: string, limit = 5): DecisionRow[] {
  return db.prepare(
    `SELECT d.id, d.action, d.reason, d.assignee, s.subject, s.meta
     FROM triage_decision d JOIN source_signal s ON s.id = d.signal_id
     WHERE d.tenant_id = ? AND d.status = 'proposed'
     ORDER BY s.received_at DESC LIMIT ?`,
  ).all(tenantId, limit).map((row) => {
    const item = row as DecisionRow
    let category: string | null = null
    if (item.meta) {
      try {
        const parsed = JSON.parse(item.meta) as { category?: string }
        category = parsed.category ?? null
      } catch { category = null }
    }
    return { ...item, category }
  })
}

export function todayTasks(db: Db, tenantId: string): PlanTask[] {
  return db.prepare(
    `SELECT id, title, status, priority, due, project_id AS project FROM task WHERE tenant_id = ? LIMIT 50`,
  ).all(tenantId) as PlanTask[]
}

export function meetingContext(db: Db, tenantId: string, events: PlanEvent[]): string {
  const lines: string[] = []
  for (const event of events.slice(0, 4)) {
    const people = db.prepare(
      `SELECT p.name, COUNT(t.id) AS open
       FROM person p LEFT JOIN task t
         ON t.tenant_id = ? AND (t.assignee_name = p.name OR t.assignee = p.id)
         AND t.status NOT IN ('done','cancelled')
       WHERE p.email IN (SELECT value FROM json_each(?))
       GROUP BY p.id ORDER BY p.name LIMIT 3`,
    ).all(tenantId, JSON.stringify(event.attendees)) as { name: string; open: number }[]
    if (people.length === 0) continue
    const time = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' }).format(new Date(event.start))
    lines.push(`• ${time} ${event.summary}: ${people.map((p) => `${p.name} (${p.open} задач)`).join(', ')}`)
  }
  return lines.length ? `**Перед встречами:**\n${lines.join('\n')}` : ''
}

export function buildDigestForTenant(db: Db, tenantId: string, date: string) {
  const allEvents: PlanEvent[] = eventsForDay(db, tenantId, date).map((e) => ({
    uid: e.uid,
    summary: prettyMeetingTitle(e.summary),
    start: e.start,
    end: e.end,
    categories: e.categories,
    attendees: e.attendees,
  }))
  const protectedBlocks = protectedFromEvents(allEvents)
  const events = allEvents.filter((e) => !isProtectedEvent(e))
  const plan = buildDayPlan({ date, tasks: todayTasks(db, tenantId), events, protectedBlocks })
  // Tasks are shown in the lower "Мои задачи" block; keep time blocks for meetings only.
  plan.blocks = plan.blocks.filter((block) => block.kind !== 'задача')
  const rawDecisions = pendingDecisions(db, tenantId, 20)
  const seenDecisions = new Set<string>()
  const decisions = rawDecisions.filter((d) => {
    const key = `${d.action}|${d.subject}`
    if (seenDecisions.has(key)) return false
    seenDecisions.add(key)
    return true
  }).slice(0, 5)
  const digest = buildDigest({
    plan: {
      date: plan.date,
      summary: `${plan.summary}, решений ${decisions.length}`,
      blocks: plan.blocks.filter((b) => !isProtectedEvent({ summary: b.title } as PlanEvent)),
    },
    decisions: decisions.map((d) => ({ id: d.id, action: d.action, subject: d.subject, reason: d.reason, assignee: d.assignee ?? undefined, category: d.category ?? undefined })),
  })
  const ownerName = (db.prepare("SELECT name FROM person WHERE id = 'p01'").get() as { name: string } | undefined)?.name
    ?? process.env.DEMO_OWNER_NAME
    ?? 'Иван Петров'
  const deadlineRows = db.prepare(
    `SELECT title, due, status, assignee_name FROM task
     WHERE tenant_id = ? AND status NOT IN ('done','cancelled') AND due IS NOT NULL
       AND substr(due, 1, 10) <= ?
     ORDER BY due ASC, title ASC LIMIT 20`,
  ).all(tenantId, date.slice(0, 10)) as { title: string; due: string; status: string; assignee_name: string | null }[]
  const overdueRows = deadlineRows.filter((t) => t.due.slice(0, 10) < date.slice(0, 10))
  const todayRows = deadlineRows.filter((t) => t.due.slice(0, 10) === date.slice(0, 10))
  todayRows.sort((a, b) => Number(a.assignee_name !== ownerName) - Number(b.assignee_name !== ownerName))
  const fmtTask = (t: { title: string; due: string; status: string; assignee_name?: string | null }) => `• ${t.title}${t.assignee_name ? ` — ${t.assignee_name}` : ''} — до ${t.due.slice(8, 10)}.${t.due.slice(5, 7)} (${t.status})`
  const deadlineBlock = overdueRows.length || todayRows.length
    ? [
        overdueRows.length ? `**Просрочено:**\n${overdueRows.map(fmtTask).join('\n')}` : '',
        todayRows.length ? `**Мои задачи на сегодня:**\n${todayRows.map(fmtTask).join('\n')}` : '',
      ].filter(Boolean).join('\n\n')
    : `**Мои задачи:**\nУ вас на сегодня задач нет.`
  const protectedEvents = allEvents.filter((e) => isProtectedEvent(e))
  const tzFormat = (iso: string) => new Intl.DateTimeFormat('ru-RU', {
    hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow',
  }).format(new Date(iso))
  const protectedBlock = protectedEvents.length
    ? `**Защищённые блоки:**\n${protectedEvents.map((e) => `• ${tzFormat(e.start)}–${tzFormat(e.end)} ${e.summary}`).join('\n')}`
    : ''
  const context = meetingContext(db, tenantId, allEvents)
  return {
    plan,
    decisions,
    message: { ...digest, text: [digest.text, deadlineBlock, protectedBlock, context].filter(Boolean).join('\n\n') },
  }
}

export async function sendDigest(
  db: Db,
  client: TelegramClient,
  opts: { tenantId: string; chatId: string | number; date?: string },
): Promise<{ messageId: number }> {
  const date = opts.date ?? new Date().toISOString().slice(0, 10)
  const built = buildDigestForTenant(db, opts.tenantId, date)
  const { message } = built
  const sent = await client.sendMessage(opts.chatId, mdToHtml(message.text), {
    parseMode: 'HTML',
    replyMarkup: { inline_keyboard: message.keyboard },
  })
  setSetting(db, `digest:state:${sent.message_id}`, JSON.stringify({
    tenantId: opts.tenantId,
    chatId: String(opts.chatId),
    baseText: message.text,
    items: built.decisions.slice(0, 5).map((d) => ({ id: d.id, subject: d.subject, action: d.action })),
  }))
  setSetting(db, `digest:choices:${sent.message_id}`, '{}')
  setSetting(db, 'last_digest_message_id', String(sent.message_id))
  logEvent(db, 'telegram.digest_sent', { type: 'tenant', id: opts.tenantId }, { messageId: sent.message_id })
  // Кнопка «✅ Утвердить всё»: callback_data требует id сообщения, поэтому добавляем её
  // отдельной правкой разметки сразу после отправки (текст не трогаем).
  {
    try {
      await client.editMessageReplyMarkup(opts.chatId, sent.message_id, {
        inline_keyboard: [
          ...message.keyboard,
          [{ text: '✅ Утвердить план', callback_data: `approveplan:${date}` }],
        ],
      })
    } catch (e) {
      logEvent(db, 'telegram.approveall_button_failed', { type: 'tenant', id: opts.tenantId }, {
        messageId: sent.message_id,
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }
  return { messageId: sent.message_id }
}

// START_METHOD_matchAssignee
// START_CONTRACT: matchAssignee
//   PURPOSE: Находит сотрудника, упомянутого в причине решения («передать Ольге Смирновой»).
//   INPUTS: { db, text - причина/тема решения }
//   OUTPUTS: { {id,name} | null } — сравнение по корню слова, чтобы ловить дательный падеж
//   SIDE_EFFECTS: нет
//   LINKS: applyDecision (задача по делегированию получает исполнителя)
// END_CONTRACT: matchAssignee
function matchAssignee(db: Db, text: string): { id: string; name: string } | null {
  if (!text) return null
  const stem = (word: string) => word
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/(ого|ему|ому|ыми|ими|ой|ей|ая|ый|ий|ое|ее|ом|ем|ам|ям|ах|ях|а|я|е|у|ю|ы|и|о)$/, '')
  const haystack = text.toLowerCase().replace(/ё/g, 'е')
  const persons = db.prepare('SELECT id, name FROM person').all() as { id: string; name: string }[]
  for (const person of persons) {
    const parts = person.name.split(/\s+/).map(stem).filter((part) => part.length >= 3)
    if (parts.length === 0) continue
    if (parts.every((part) => haystack.includes(part))) return { id: person.id, name: person.name }
  }
  return null
}
// END_METHOD_matchAssignee

export function applyDecision(
  db: Db,
  decisionId: string,
  tenantId: string,
  approve: boolean,
  notify: (input: { to: string; subject: string; body: string }) => unknown = sendYandexMail,
): string | null {
  const decision = db.prepare('SELECT * FROM triage_decision WHERE id = ?').get(decisionId) as
    | { id: string; action: string; reason: string; assignee: string | null; status: string }
    | undefined
  if (!decision) return null
  if (decision.status !== 'proposed') return `уже обработано: ${decision.status}`

  let mailMeeting: ReturnType<typeof createMeetingFromEmail> = null
  let delegatedTask: { title: string; assigneeName: string; assigneeEmail: string | null } | null = null
  db.transaction(() => {
    db.prepare("UPDATE triage_decision SET status = ? WHERE id = ?")
      .run(approve ? 'approved' : 'rejected', decisionId)
    if (approve) mailMeeting = createMeetingFromEmail(db, decisionId, tenantId)
    if (approve && decision.action === 'делегировать') {
      const now = new Date().toISOString()
      const signal = db.prepare(
        'SELECT subject FROM source_signal s JOIN triage_decision d ON d.signal_id = s.id WHERE d.id = ?',
      ).get(decisionId) as { subject: string } | undefined
      const taskId = `task:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
      // Сначала берём исполнителя, выбранного правилом, затем ищем его в тексте.
      const personById = decision.assignee
        ? db.prepare('SELECT id, name, email FROM person WHERE id = ? OR name = ? LIMIT 1').get(decision.assignee, decision.assignee) as { id: string; name: string; email: string | null } | undefined
        : undefined
      const fallback = matchAssignee(db, `${decision.reason} ${signal?.subject ?? ''}`)
      const assignee = personById ?? fallback
      db.prepare(
        `INSERT INTO task(id, tenant_id, title, description, status, priority, assignee, assignee_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'open', 'normal', ?, ?, ?, ?)`,
      ).run(taskId, tenantId, signal?.subject ?? 'Задача из триажа', `${decision.reason}\n\ntriage:${decisionId}`,
        assignee?.id ?? null, assignee?.name ?? null, now, now)
      if (assignee) {
        const email = 'email' in assignee ? assignee.email : null
        delegatedTask = { title: signal?.subject ?? 'Задача из триажа', assigneeName: assignee.name, assigneeEmail: email ?? null }
      }
    }
  })()
  if (approve && delegatedTask?.assigneeEmail) {
    try {
      notify({
        to: delegatedTask.assigneeEmail,
        subject: `Новая задача: ${delegatedTask.title}`,
        body: `${delegatedTask.assigneeName}, вам назначена задача.\n\n${delegatedTask.title}\n\nЗадача создана после утверждения плана руководителя.`,
      })
    } catch (e) {
      logEvent(db, 'triage.task_mail_failed', { type: 'task', id: decisionId }, { error: e instanceof Error ? e.message : String(e) })
    }
  }
  if (approve && mailMeeting) {
    try {
      createYandexEvent({
        summary: mailMeeting.title,
        start: mailMeeting.start,
        end: mailMeeting.end,
        description: `Встреча создана из письма\nПодключиться: ${DION_ROOM_URL}\nКод доступа: ${DION_ACCESS_CODE}`,
        location: DION_ROOM_URL,
      })
    } catch (e) {
      console.warn('mail meeting Yandex:', e instanceof Error ? e.message : String(e))
    }
  }
  return approve ? 'принято' : 'отклонено'
}

export async function sendProtocol(
  db: Db,
  client: TelegramClient,
  opts: { protocolId: string; chatId: string | number },
): Promise<{ messageId: number }> {
  return sendProtocolApproval(db, client, opts)
}

async function sendFollowupMessage(
  db: Db,
  client: TelegramClient,
  chatId: string | number,
  row: { id: string; role: string | null; question: string; due: string | null; depends_on: string | null },
): Promise<void> {
  let text = `${row.role ? `Для ${row.role}: ` : ''}${row.question}`
  if (row.due) text += `\nСрок: ${row.due.slice(8, 10)}.${row.due.slice(5, 7)}`
  if (row.depends_on) {
    const dep = db.prepare('SELECT title, status FROM task WHERE id = ?').get(row.depends_on) as { title: string; status: string } | undefined
    if (dep) text += dep.status === 'done' ? `\nПредыдущая задача выполнена: ${dep.title}` : `\nЖдёт: ${dep.title}`
  }
  await client.sendMessage(chatId, text, {
    replyMarkup: { inline_keyboard: [[
      { text: '🟡 В работе', callback_data: `followup:${row.id}:in_progress` },
      { text: '✅ Готово', callback_data: `followup:${row.id}:done` },
      { text: '✏️ Изменилась', callback_data: `followup:${row.id}:changed` },
    ]] },
  })
  db.prepare("UPDATE protocol_followup SET status = 'sent' WHERE id = ?").run(row.id)
}

async function sendResolvedQuestion(client: TelegramClient, chatId: string | number, followupId: string, title: string): Promise<void> {
  await client.sendMessage(chatId, `Вопрос по задаче решён?\n${title}`, {
    replyMarkup: { inline_keyboard: [[
      { text: '✅ Решён', callback_data: `resolved:${followupId}:yes` },
      { text: '⏳ Ещё в работе', callback_data: `resolved:${followupId}:no` },
      { text: '✏️ Изменилась', callback_data: `resolved:${followupId}:changed` },
    ]] },
  })
}

export async function sendFollowupCards(
  db: Db,
  client: TelegramClient,
  opts: { protocolId: string; tenantId: string; chatId: string | number },
): Promise<{ sent: number; blocked: number }> {
  const rows = createFollowupsForProtocol(db, opts.protocolId, opts.tenantId)
  let sent = 0
  let blocked = 0
  for (const row of rows) {
    if (['sent', 'done', 'approved', 'rejected', 'change_pending', 'awaiting_text'].includes(row.status)) continue
    if (!dependencyDone(db, row.task_id)) {
      db.prepare("UPDATE protocol_followup SET status = 'blocked' WHERE id = ?").run(row.id)
      blocked++
      continue
    }
    if (row.status === 'blocked') db.prepare("UPDATE protocol_followup SET status = 'open' WHERE id = ?").run(row.id)
    await sendFollowupMessage(db, client, opts.chatId, row)
    sent++
  }
  return { sent, blocked }
}

export function parseSendCommand(text: string): { to: string; subject: string; body: string } | null {
  const rest = text.replace(/^\/send\s*/, '')
  const parts = rest.split('|').map((p) => p.trim())
  if (parts.length < 3) return null
  const [to, subject, ...body] = parts
  if (!to.includes('@') || !subject) return null
  return { to, subject, body: body.join(' | ') }
}

export interface TelegramIncomingMessage {
  message_id: number
  chat: { id: number }
  text?: string
  caption?: string
  voice?: { file_id: string }
  audio?: { file_id: string }
  document?: { file_id: string; file_name?: string }
  photo?: { file_id: string }[]
}

export interface UpdateLike {
  update_id: number
  message?: TelegramIncomingMessage
  callback_query?: { id: string; data?: string; message?: { message_id: number; chat: { id: number } } }
}

function ensureChatHistory(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS chat_message (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id  TEXT NOT NULL,
    chat_id    TEXT NOT NULL,
    role       TEXT NOT NULL,
    text       TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS chat_message_chat ON chat_message(tenant_id, chat_id, id)')
}

export function buildChatPrompt(history: { role: string; text: string }[], text: string): string {
  if (history.length === 0) return text
  const lines = history.map((m) => `${m.role === 'user' ? 'Пользователь' : 'Ассистент'}: ${m.text.slice(0, 600)}`)
  return `Предыдущий диалог (учитывай, что вопрос может относиться к нему):\n${lines.join('\n')}\n\nТекущий вопрос: ${text}`
}

async function chatReply(
  db: Db,
  client: TelegramClient,
  chatId: string | number,
  tenantId: string,
  text: string,
): Promise<void> {
  try {
    ensureChatHistory(db)
    const history = (db.prepare(
      'SELECT role, text FROM chat_message WHERE tenant_id = ? AND chat_id = ? ORDER BY id DESC LIMIT 8',
    ).all(tenantId, String(chatId)) as { role: string; text: string }[]).reverse()
    db.prepare('INSERT INTO chat_message(tenant_id, chat_id, role, text, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(tenantId, String(chatId), 'user', text.slice(0, 2000), new Date().toISOString())
    const result = await chatWithAgent(process.env.WORKPLACE_DB ?? 'workplace.db', tenantId, buildChatPrompt(history, text))
    db.prepare('INSERT INTO chat_message(tenant_id, chat_id, role, text, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(tenantId, String(chatId), 'assistant', result.answer.slice(0, 2000), new Date().toISOString())
    await client.sendMessage(chatId, result.answer)
    logEvent(db, 'chat.answered', { type: 'tenant', id: tenantId }, { steps: result.steps, history: history.length })
  } catch (e) {
    await client.sendMessage(chatId, `Не получилось: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Markdown → Telegram HTML: **жирный**, *курсив*, `код`, ```блок```, [ссылка](url).
export function mdToHtml(text: string): string {
  const codeBlocks: string[] = []
  let out = text.replace(/```([\s\S]*?)```/g, (_m, code: string) => {
    codeBlocks.push(`<pre>${escapeHtml(code.trim())}</pre>`)
    return `\u0000${codeBlocks.length - 1}\u0000`
  })
  out = escapeHtml(out)
  out = out.replace(/`([^`\n]+)`/g, '<code>$1</code>')
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>')
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
  out = out.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => codeBlocks[Number(i)] ?? '')
  return out
}

function splitTelegram(text: string, limit = 3500): string[] {
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > limit) {
    const slice = rest.slice(0, limit)
    const cut = Math.max(slice.lastIndexOf('\n\n'), slice.lastIndexOf('\n'), slice.lastIndexOf('. '))
    const at = cut > limit * 0.5 ? cut + 1 : limit
    chunks.push(rest.slice(0, at).trim())
    rest = rest.slice(at).trim()
  }
  if (rest) chunks.push(rest)
  return chunks
}

// Плейсхолдер «Размышляю…»: первое сообщение бота редактируется, пока агент думает.
async function withThinking<T extends TelegramClient>(client: T, chatId: string | number): Promise<T> {
  const dots = ['', '.', '..', '...']
  let index = 0
  let stopped = false
  let used = false
  let messageId: number | null = null
  try {
    messageId = (await client.sendMessage(chatId, 'Размышляю…')).message_id
  } catch {
    return client
  }
  const timer = setInterval(() => {
    if (stopped || messageId === null) return
    index = (index + 1) % dots.length
    client.editMessageText(chatId, messageId, `Размышляю${dots[index]}`).catch(() => {})
  }, 700)
  timer.unref?.()
  const stop = () => {
    stopped = true
    clearInterval(timer)
  }
  const proxy = new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'sendMessage') {
        return async (chat: string | number, text: string, opts: Record<string, unknown> = {}) => {
          stop()
          const chunks = splitTelegram(text)
          const alreadyHtml = opts.parseMode === 'HTML'
          const format = (value: string) => alreadyHtml ? value : mdToHtml(value)
          if (!used && messageId !== null && String(chat) === String(chatId)) {
            used = true
            await target.editMessageText(chat, messageId, format(chunks[0]), { parseMode: 'HTML', ...opts })
            for (const chunk of chunks.slice(1)) {
              await target.sendMessage(chat, format(chunk), { parseMode: 'HTML' })
            }
            return { message_id: messageId }
          }
          const first = await target.sendMessage(chat, format(chunks[0]), { parseMode: 'HTML', ...opts })
          for (const chunk of chunks.slice(1)) {
            await target.sendMessage(chat, format(chunk), { parseMode: 'HTML' })
          }
          return first
        }
      }
      if (prop === 'editMessageText') {
        return async (chat: string | number, id: number, text: string, opts: Record<string, unknown> = {}) =>
          target.editMessageText(chat, id, opts.parseMode === 'HTML' ? text : mdToHtml(text), { parseMode: 'HTML', ...opts })
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as T
  return proxy
}

function loadDigestState(db: Db, messageId: number): DigestState | null {
  return parseDigestState(getSetting(db, `digest:state:${messageId}`))
}

function loadDigestChoices(db: Db, messageId: number): Record<string, boolean> {
  return parseDigestChoices(getSetting(db, `digest:choices:${messageId}`))
}

// START_METHOD_revertDecision
// START_CONTRACT: revertDecision
//   PURPOSE: Мягкий откат решения из дайджеста: вернуть в очередь, а задачи пометить cancelled.
//   INPUTS: { db, decisionId, tenantId }
//   OUTPUTS: { boolean - false, если решения нет }
//   SIDE_EFFECTS: UPDATE triage_decision (proposed) + UPDATE task (cancelled, closed_at), событие decision.reverted
//   LINKS: workplace/src/api/telegram.ts (change:), tests на копии БД (scenario1-smoke)
// END_CONTRACT: revertDecision
export function revertDecision(db: Db, decisionId: string, tenantId: string): boolean {
  const decision = db.prepare('SELECT status FROM triage_decision WHERE id = ?').get(decisionId) as { status: string } | undefined
  if (!decision) return false
  const now = new Date().toISOString()
  db.transaction(() => {
    db.prepare("UPDATE triage_decision SET status = 'proposed' WHERE id = ?").run(decisionId)
    const tasks = db.prepare(
      'SELECT id, status FROM task WHERE tenant_id = ? AND description LIKE ?',
    ).all(tenantId, `%triage:${decisionId}%`) as { id: string; status: string }[]
    // Мягкий откат: задача не удаляется, а остаётся в канбане (Done/Cancelled) с историей.
    for (const task of tasks) {
      db.prepare("UPDATE task SET status = 'cancelled', closed_at = ?, updated_at = ? WHERE id = ?").run(now, now, task.id)
      logEvent(db, 'decision.reverted', { type: 'decision', id: decisionId }, {
        decisionId,
        taskId: task.id,
        oldStatus: task.status,
        actor: 'owner',
        tenantId,
      })
    }
    if (tasks.length === 0) {
      logEvent(db, 'decision.reverted', { type: 'decision', id: decisionId }, {
        decisionId,
        taskId: null,
        oldStatus: null,
        actor: 'owner',
        tenantId,
      })
    }
  })()
  return true
}
// END_METHOD_revertDecision

export async function handleUpdate(
  db: Db,
  client: TelegramClient,
  update: UpdateLike,
  opts: { tenantId: string; chatId: string | number },
): Promise<void> {
  if (update.callback_query) {
    const data = update.callback_query.data ?? ''
    if (data.startsWith('pi:')) {
      const message = update.callback_query.message
      if (message) {
        await handleProtocolItemCallback(db, client, {
          data, chatId: message.chat.id, messageId: message.message_id, tenantId: opts.tenantId,
        })
      }
      await client.answerCallbackQuery(update.callback_query.id, 'сохранено')
      return
    }
    if (data.startsWith('protoall:')) {
      const message = update.callback_query.message
      if (message) {
        await handleProtocolApproveAll(db, client, {
          short: data.slice('protoall:'.length), chatId: message.chat.id,
          messageId: message.message_id, tenantId: opts.tenantId,
        })
      }
      await client.answerCallbackQuery(update.callback_query.id, 'утверждено')
      return
    }
    if (data.startsWith('followup:')) {
      const rest = data.slice('followup:'.length)
      const cut = rest.lastIndexOf(':')
      const followupId = cut > 0 ? rest.slice(0, cut) : rest
      const status = cut > 0 ? rest.slice(cut + 1) : ''
      const message = update.callback_query.message
      if (status === 'changed') {
        const row = beginWordingChange(db, followupId, String(message?.chat.id ?? ''))
        if (message) await client.editMessageText(message.chat.id, message.message_id, row ? 'Напишите новую формулировку одним сообщением.' : 'Вопрос не найден.')
        await client.answerCallbackQuery(update.callback_query.id, row ? 'жду новую формулировку' : 'не найдено')
        return
      }
      const result = answerFollowup(db, followupId, status as 'in_progress' | 'done')
      if (message) await client.editMessageText(message.chat.id, message.message_id, result ? `Ответ: ${status === 'done' ? 'готово' : 'в работе'}` : 'Вопрос не найден.')
      if (result?.taskStatus === 'done' && message) {
        const task = db.prepare('SELECT title FROM task WHERE id = ?').get(result.followup.task_id) as { title: string } | undefined
        await sendResolvedQuestion(client, message.chat.id, result.followup.id, task?.title ?? '')
        const opened = unblockDependents(db, result.followup.task_id)
        for (const row of opened) await sendFollowupMessage(db, client, message.chat.id, row)
      }
      await client.answerCallbackQuery(update.callback_query.id, result ? 'сохранено' : 'не найдено')
      return
    }
    if (data.startsWith('resolved:')) {
      const rest = data.slice('resolved:'.length)
      const cut = rest.lastIndexOf(':')
      const followupId = cut > 0 ? rest.slice(0, cut) : rest
      const action = cut > 0 ? rest.slice(cut + 1) : ''
      const message = update.callback_query.message
      if (action === 'changed') {
        const row = beginWordingChange(db, followupId, String(message?.chat.id ?? ''))
        if (message) await client.editMessageText(message.chat.id, message.message_id, row ? 'Напишите новую формулировку одним сообщением.' : 'Вопрос не найден.')
        await client.answerCallbackQuery(update.callback_query.id, row ? 'жду новую формулировку' : 'не найдено')
        return
      }
      const result = answerResolved(db, followupId, action === 'yes')
      if (message) await client.editMessageText(message.chat.id, message.message_id, result ? (action === 'yes' ? 'Вопрос закрыт.' : 'Возвращено в работу.') : 'Вопрос не найден.')
      await client.answerCallbackQuery(update.callback_query.id, result ? 'сохранено' : 'не найдено')
      return
    }
    if (data.startsWith('wordingapprove:') || data.startsWith('wordingreject:')) {
      const approve = data.startsWith('wordingapprove:')
      const followupId = data.slice((approve ? 'wordingapprove:' : 'wordingreject:').length)
      const result = decideWording(db, followupId, approve)
      if (result && approve) {
        const link = db.prepare("SELECT external_id FROM external_link WHERE entity_type = 'task' AND entity_id = ? AND system = 'jira'").get(result.followup.task_id) as { external_id: string } | undefined
        if (link) {
          try {
            const { jiraUpdateIssue } = await import('../connectors/atlassian-cloud.ts')
            await jiraUpdateIssue(link.external_id, result.taskTitle)
          } catch {}
        }
      }
      const message = update.callback_query.message
      if (message) await client.editMessageText(message.chat.id, message.message_id, result ? (approve ? `Согласовано: ${result.taskTitle}` : `Отклонено. Остаётся: ${result.taskTitle}`) : 'Запрос не найден.')
      await client.answerCallbackQuery(update.callback_query.id, result ? (approve ? 'согласовано' : 'отклонено') : 'не найдено')
      return
    }
    if (data.startsWith('protocolreject:')) {
      const protocolId = data.slice('protocolreject:'.length)
      db.prepare("UPDATE protocol SET status = 'rejected' WHERE id = ? AND tenant_id = ?").run(protocolId, opts.tenantId)
      const message = update.callback_query.message
      if (message) await client.editMessageText(message.chat.id, message.message_id, 'Протокол отклонён. Задачи и письмо не создавались.')
      await client.answerCallbackQuery(update.callback_query.id, 'протокол отклонён')
      return
    }
    if (data.startsWith('protocol:')) {
      const protocolId = data.slice('protocol:'.length)
      const message = update.callback_query.message
      try {
        const yandex = await import('../connectors/yandex.ts')
        const applied = await applyProtocol(db, protocolId, opts.tenantId, {
          sendMail: async (input) => yandex.sendMail({ to: input.to, subject: input.subject, body: input.body }),
          createEvent: async (input) => yandex.createEvent({ summary: input.subject, start: input.start, end: input.end, description: input.body }),
        })
        const createdTasks = db.prepare('SELECT title FROM task WHERE source_protocol_id = ? ORDER BY created_at DESC LIMIT 6').all(protocolId) as { title: string }[]
        const lines = [
          'Протокол утверждён',
          `Задач создано: ${applied.tasksCreated} (пропущено ${applied.tasksSkipped})`,
          ...createdTasks.map((t) => `• ${t.title}`),
          applied.mailed ? 'Письмо отправлено в Яндекс' : 'Письмо сохранено черновиком',
          applied.mailError ? `Ошибка почты: ${applied.mailError}` : '',
          applied.eventsCreated ? `Встреч создано: ${applied.eventsCreated}` : '',
          applied.notified ? `Писем подчинённым: ${applied.notified}` : '',
          applied.confluence?.url ? `Confluence: ${applied.confluence.url}` : '',
        ].filter(Boolean)
        if (message) await client.editMessageText(message.chat.id, message.message_id, lines.join('\n'))
        await client.answerCallbackQuery(update.callback_query.id, 'протокол утверждён')
      } catch (e) {
        await client.answerCallbackQuery(update.callback_query.id, e instanceof Error ? e.message : 'ошибка')
      }
      return
    }
    const callbackMessage = update.callback_query.message
    if (data.startsWith('approveplan:')) {
      const planDate = data.slice('approveplan:'.length)
      let approvedDecisions = 0
      if (callbackMessage) {
        const state = loadDigestState(db, callbackMessage.message_id)
        if (state) {
          const choices = loadDigestChoices(db, callbackMessage.message_id)
          const remaining = state.items.filter((item) => typeof choices[item.id] !== 'boolean')
          for (const item of remaining) {
            if (applyDecision(db, item.id, state.tenantId || opts.tenantId, true) === 'принято') approvedDecisions++
            choices[item.id] = true
          }
          setSetting(db, `digest:choices:${callbackMessage.message_id}`, JSON.stringify(choices))
        }
      }
      try {
        const result = await applyDayPlan(db, planDate, opts.tenantId)
        if (callbackMessage) {
          await client.editMessageText(callbackMessage.chat.id, callbackMessage.message_id,
            `План на ${planDate} утверждён.\nРешений утверждено: ${approvedDecisions}.\nВстреч создано: ${result.meetingsCreated}, пропущено: ${result.meetingsSkipped}.\nЗадач создано: ${result.tasksCreated}, пропущено: ${result.tasksSkipped}.\nЗащищённых блоков: ${result.protectedCreated}, пропущено: ${result.protectedSkipped}.`,
            { replyMarkup: { inline_keyboard: [] } }).catch(() => {})
        }
        await client.answerCallbackQuery(update.callback_query.id, 'план утверждён')
      } catch (e) {
        await client.answerCallbackQuery(update.callback_query.id, e instanceof Error ? e.message : 'ошибка')
      }
      return
    }
    if (data.startsWith('approveall:')) {
      const messageId = Number(data.slice('approveall:'.length))
      if (!callbackMessage || !Number.isFinite(messageId)) {
        await client.answerCallbackQuery(update.callback_query.id, 'дайджест не найден')
        return
      }
      const state = loadDigestState(db, messageId)
      if (!state) {
        await client.answerCallbackQuery(update.callback_query.id, 'дайджест не найден')
        return
      }
      const choices = loadDigestChoices(db, messageId)
      const remaining = state.items.filter((item) => typeof choices[item.id] !== 'boolean')
      if (remaining.length === 0) {
        // Все решения уже обработаны: текст не перерисовываем, только убираем кнопку «Утвердить всё».
        try {
          await client.editMessageReplyMarkup(callbackMessage.chat.id, messageId, {
            inline_keyboard: state.items.map((item, index) => [
              { text: `↩️ Изменить ${index + 1}`, callback_data: `change:${item.id}` },
            ]),
          })
        } catch {
          // «message is not modified» и подобное — не ошибка для пользователя.
        }
        await client.answerCallbackQuery(update.callback_query.id, 'все решения уже обработаны')
        return
      }
      const digestTenant = state.tenantId || opts.tenantId
      let approved = 0
      for (const item of remaining) {
        if (applyDecision(db, item.id, digestTenant, true) === 'принято') approved += 1
        choices[item.id] = true
      }
      setSetting(db, `digest:choices:${messageId}`, JSON.stringify(choices))
      const rendered = renderDigestState(state, choices, messageId)
      try {
        await client.editMessageText(callbackMessage.chat.id, messageId, mdToHtml(rendered.text), {
          parseMode: 'HTML', replyMarkup: { inline_keyboard: rendered.keyboard },
        })
      } catch (e) {
        logEvent(db, 'telegram.approveall_edit_failed', { type: 'tenant', id: digestTenant }, {
          messageId,
          error: e instanceof Error ? e.message : String(e),
        })
      }
      await client.answerCallbackQuery(update.callback_query.id, `утверждено: ${approved}`)
      return
    }
    if (data.startsWith('change:')) {
      const decisionId = data.slice('change:'.length)
      if (callbackMessage) {
        revertDecision(db, decisionId, opts.tenantId)
        const choices = loadDigestChoices(db, callbackMessage.message_id)
        delete choices[decisionId]
        setSetting(db, `digest:choices:${callbackMessage.message_id}`, JSON.stringify(choices))
        const state = loadDigestState(db, callbackMessage.message_id)
        if (state) {
          const rendered = renderDigestState(state, choices, callbackMessage.message_id)
          await client.editMessageText(callbackMessage.chat.id, callbackMessage.message_id, mdToHtml(rendered.text), {
            parseMode: 'HTML', replyMarkup: { inline_keyboard: rendered.keyboard },
          })
        }
      }
      await client.answerCallbackQuery(update.callback_query.id, 'можно выбрать заново')
      return
    }
    const parsed = parseCallback(data)
    if (!parsed) {
      await client.answerCallbackQuery(update.callback_query.id, 'неизвестное действие')
      return
    }
    const result = applyDecision(db, parsed.id, opts.tenantId, parsed.kind === 'approve')
    if (callbackMessage) {
      const choices = loadDigestChoices(db, callbackMessage.message_id)
      choices[parsed.id] = parsed.kind === 'approve'
      setSetting(db, `digest:choices:${callbackMessage.message_id}`, JSON.stringify(choices))
      const state = loadDigestState(db, callbackMessage.message_id)
      if (state) {
        const rendered = renderDigestState(state, choices, callbackMessage.message_id)
        await client.editMessageText(callbackMessage.chat.id, callbackMessage.message_id, mdToHtml(rendered.text), {
          parseMode: 'HTML', replyMarkup: { inline_keyboard: rendered.keyboard },
        })
      }
    }
    await client.answerCallbackQuery(update.callback_query.id, result ?? 'решение не найдено')
    return
  }

  const text = update.message?.text?.trim()
  if (text) client = await withThinking(client, update.message!.chat.id)
  const explicitRemember = /^\/remember\s+([\s\S]+)/i.exec(text ?? '')
  const dictated = /^(?:запомни|запомните)[:,]?\s*([\s\S]+)/i.exec(text ?? '')
  const correctionPhrase = /(больше так не делай|не назначай|теперь .* вместо|это важно,? запомни)/i.test(text ?? '')
  const instruction = explicitRemember?.[1] ?? dictated?.[1] ?? (correctionPhrase ? text : null)
  if (instruction && text !== '/remember') {
    try {
      const { addInstruction } = await import('../agent/learning.ts')
      addInstruction(db, opts.tenantId, instruction, 'telegram')
      await client.sendMessage(update.message!.chat.id, `Запомнил и буду учитывать:\n«${instruction.slice(0, 300)}»`)
    } catch (e) {
      await client.sendMessage(update.message!.chat.id, `Не смог запомнить: ${e instanceof Error ? e.message : String(e)}`)
    }
    return
  }
  if (text?.startsWith('/bind ')) {
    const target = text.slice('/bind '.length).trim()
    const tenantRow = db.prepare('SELECT id, name FROM tenant WHERE id = ?').get(target) as { id: string; name: string } | undefined
    if (!tenantRow) {
      await client.sendMessage(update.message!.chat.id, `Неизвестный профиль: ${target}`)
      return
    }
    setSetting(db, `tenant_chat:${tenantRow.id}`, String(update.message!.chat.id))
    db.prepare('DELETE FROM app_setting WHERE key = ?').run(`tenant_override:${update.message!.chat.id}`)
    await client.sendMessage(update.message!.chat.id, `Этот чат привязан к профилю «${tenantRow.name}» (${tenantRow.id}).`)
    return
  }
  if (text?.startsWith('/tenant ')) {
    const target = text.slice('/tenant '.length).trim()
    if (target === 'auto' || target === 'off') {
      db.prepare('DELETE FROM app_setting WHERE key = ?').run(`tenant_override:${update.message!.chat.id}`)
      await client.sendMessage(update.message!.chat.id, 'Переключение профиля снято.')
      return
    }
    const tenantRow = db.prepare('SELECT id, name FROM tenant WHERE id = ?').get(target) as { id: string; name: string } | undefined
    if (!tenantRow) {
      await client.sendMessage(update.message!.chat.id, `Неизвестный профиль: ${target}`)
      return
    }
    setSetting(db, `tenant_override:${update.message!.chat.id}`, tenantRow.id)
    await client.sendMessage(update.message!.chat.id, `Переключился на профиль «${tenantRow.name}» (${tenantRow.id}).`)
    return
  }
  if (text === '/start') {
    setSetting(db, 'bot:last_start_chat', String(update.message!.chat.id))
    logEvent(db, 'telegram.start', { type: 'chat', id: String(update.message!.chat.id) }, {})
    await client.sendMessage(update.message!.chat.id, 'Я рядом. Команды: /digest — план и решения, /help — помощь.')
    return
  }
  if (text === '/digest') {
    await sendDigest(db, client, { tenantId: opts.tenantId, chatId: update.message!.chat.id, date: demoToday() })
    return
  }
  if (text === '/help') {
    await client.sendMessage(
      update.message!.chat.id,
      'Я присылаю план дня и решения, которые ждут только вас. Кнопки ✅/❌ под сообщением сохраняют решение.\n\n' +
      'Команды: /digest — план, /tasks — задачи, /today — встречи, /mail — разобрать почту, /protocols — протоколы, /protocol — утвердить протокол, ' +
      '/decisions — очередь решений, /team — просрочки команды, /stats — экономия, /person Имя — сводка по сотруднику, /remember текст — запомнить указание, /help — справка.\n\n' +
      'Можно просто написать мне задачу или вопрос — отвечу и, если нужно, создам задачу. Голосовые и файлы тоже принимаю.'
    )
    return
  }

  if (text?.startsWith('/person')) {
    const query = text.slice('/person'.length).trim()
    if (!query) {
      await client.sendMessage(update.message!.chat.id, 'Кого посмотреть? Например: /person Оксана')
      return
    }
    const like = `%${query}%`
    const person = db.prepare('SELECT id, name, post FROM person WHERE name LIKE ? OR email LIKE ? LIMIT 1')
      .get(like, like) as { id: string; name: string; post: string | null } | undefined
    if (!person) {
      await client.sendMessage(update.message!.chat.id, `Не нашёл человека по «${query}».`)
      return
    }
    const tasks = db.prepare(
      `SELECT title, status, due FROM task WHERE tenant_id = ? AND (assignee_name LIKE ? OR assignee = ?)
       ORDER BY created_at DESC LIMIT 5`,
    ).all(opts.tenantId, like, person.id) as { title: string; status: string; due: string | null }[]
    const meetings = db.prepare(
      'SELECT COUNT(1) AS n FROM meeting WHERE tenant_id = ? AND participants_json LIKE ?',
    ).get(opts.tenantId, like) as { n: number }
    const last = db.prepare(
      `SELECT title, started_at FROM meeting WHERE tenant_id = ? AND participants_json LIKE ?
       ORDER BY started_at DESC LIMIT 1`,
    ).get(opts.tenantId, like) as { title: string; started_at: string } | undefined
    const lines = [
      `${person.name}${person.post ? ` — ${person.post}` : ''}`,
      `Встреч: ${meetings.n}${last ? `, последняя: ${last.title} (${last.started_at.slice(0, 10)})` : ''}`,
      tasks.length
        ? `Задачи:\n${tasks.map((t) => `• ${t.title} — ${t.status}${t.due ? `, до ${t.due}` : ''}`).join('\n')}`
        : 'Задач нет',
    ]
    await client.sendMessage(update.message!.chat.id, lines.join('\n'))
    return
  }
  if (text === '/protocol' || text?.startsWith('/protocol ')) {
    let protocolId = text.slice('/protocol'.length).trim()
    if (!protocolId) {
      const row = db.prepare("SELECT id FROM protocol WHERE tenant_id = ? AND status = 'proposed' ORDER BY created_at ASC LIMIT 1")
        .get(opts.tenantId) as { id: string } | undefined
      protocolId = row?.id ?? ''
    }
    if (!protocolId) {
      await client.sendMessage(update.message!.chat.id, 'Нет протокола на утверждение.')
      return
    }
    await sendProtocol(db, client, { protocolId, chatId: update.message!.chat.id })
    return
  }
  if (text === '/newprotocol' || text?.startsWith('/newprotocol ')) {
    const meetingId = text.slice('/newprotocol'.length).trim()
    if (!meetingId) {
      const rows = db.prepare('SELECT id, title FROM meeting WHERE tenant_id = ? ORDER BY started_at DESC LIMIT 8').all(opts.tenantId) as { id: string; title: string }[]
      await client.sendMessage(update.message!.chat.id, `Укажите id встречи:\n${rows.map((m) => `• ${m.id} — ${m.title}`).join('\n')}`)
      return
    }
    await client.sendMessage(update.message!.chat.id, 'Готовлю протокол по встрече…')
    try {
      const { runProtocol } = await import('../agent/tasks/protocol.ts')
      const result = await runProtocol(db, meetingId, { tenantId: opts.tenantId })
      const row = db.prepare('SELECT id FROM protocol WHERE meeting_id = ? AND tenant_id = ?').get(meetingId, opts.tenantId) as { id: string } | undefined
      if (!row) throw new Error('протокол не сохранился')
      await client.sendMessage(update.message!.chat.id, `Протокол готов: решений ${result.protocol.decisions.length}, задач ${result.protocol.tasks.length}.`)
      await sendProtocol(db, client, { protocolId: row.id, chatId: update.message!.chat.id })
    } catch (e) {
      await client.sendMessage(update.message!.chat.id, `Не получилось: ${e instanceof Error ? e.message : String(e)}`)
    }
    return
  }

  if (text?.startsWith('/say ')) {
    const phrase = text.slice('/say '.length).trim()
    const { avatarSpeak, avatarStatus } = await import('../avatar/client.ts')
    const status = await avatarStatus()
    if (!status.running) {
      await client.sendMessage(update.message!.chat.id, 'Аватар не запущен: включите его в админке, вкладка «Аватар».')
      return
    }
    const result = await avatarSpeak(phrase)
    await client.sendMessage(update.message!.chat.id, result.ok ? `Аватар говорит: ${phrase}` : `Не получилось: ${result.error}`)
    return
  }
  if (text === '/avatar' || text?.startsWith('/avatar ')) {
    const { avatarSpeak, avatarStatus, startAvatar, stopAvatar } = await import('../avatar/client.ts')
    const action = text.slice('/avatar'.length).trim()
    if (action === 'start') {
      const status = await startAvatar()
      await client.sendMessage(update.message!.chat.id, status.running ? 'Аватар запущен.' : 'Не удалось запустить аватар.')
      return
    }
    if (action === 'stop') {
      await stopAvatar()
      await client.sendMessage(update.message!.chat.id, 'Аватар остановлен.')
      return
    }
    if (action.startsWith('сказать ') || action.startsWith('say ')) {
      const phrase = action.replace(/^(сказать|say)\s+/, '')
      const result = await avatarSpeak(phrase)
      await client.sendMessage(update.message!.chat.id, result.ok ? 'Сказано.' : `Ошибка: ${result.error}`)
      return
    }
    const status = await avatarStatus()
    await client.sendMessage(
      update.message!.chat.id,
      status.running ? `Аватар запущен. Голос: ${status.voice}, рендерер: ${status.renderer}.` : 'Аватар остановлен.',
    )
    return
  }
  if (text === '/team' || text === '/team_deadlines') {
    const owner = (db.prepare("SELECT name FROM person WHERE id = 'p01'").get() as { name: string } | undefined)?.name ?? 'Иван Петров'
    const date = demoToday()
    const rows = db.prepare(
      `SELECT assignee_name, title, due FROM task
       WHERE tenant_id = ? AND status NOT IN ('done','cancelled') AND due IS NOT NULL
         AND COALESCE(assignee_name, '') <> ? AND substr(due, 1, 10) < ?
       ORDER BY assignee_name, due ASC LIMIT 40`,
    ).all(opts.tenantId, owner, date) as { assignee_name: string | null; title: string; due: string }[]
    if (rows.length === 0) {
      await client.sendMessage(update.message!.chat.id, 'Просроченных задач у команды нет.')
      return
    }
    const groups = new Map<string, string[]>()
    for (const row of rows) {
      const who = row.assignee_name || 'без исполнителя'
      const list = groups.get(who) ?? []
      list.push(`• ${row.title} — до ${row.due.slice(8, 10)}.${row.due.slice(5, 7)}`)
      groups.set(who, list)
    }
    const body = [...groups.entries()].map(([who, items]) => `${who}:\n${items.join('\n')}`).join('\n\n')
    await client.sendMessage(update.message!.chat.id, `Просроченные задачи команды:\n\n${body}`)
    return
  }
  if (text === '/tasks') {
    const rows = db.prepare(
      "SELECT title, status FROM task WHERE tenant_id = ? AND status NOT IN ('done','cancelled') ORDER BY created_at DESC LIMIT 15",
    ).all(opts.tenantId) as { title: string; status: string }[]
    const body = rows.length ? rows.map((r) => `• [${r.status}] ${r.title}`).join('\n') : 'открытых задач нет'
    await client.sendMessage(update.message!.chat.id, `Задачи:\n${body}`)
    return
  }
  if (text === '/hooks') return
  if (text === '/mail') {
    try {
      const result = await syncMailbox(db, opts.tenantId)
      const triaged = result.triaged && 'error' in result.triaged
        ? `Ошибка разбора: ${result.triaged.error}`
        : result.triaged
          ? `Решений: ${result.triaged.decisions}`
          : 'Новых писем нет — разбор не требуется.'
      const auto = result.autopilot
        ? ` Автопилот: задач ${result.autopilot.tasks}, встреч ${result.autopilot.meetings}, в сводку ${result.autopilot.summarized}, проигнорировано ${result.autopilot.ignored}.`
        : ''
      await client.sendMessage(update.message!.chat.id,
        `Разбор почты ${result.folder}: получено ${result.fetched}, новых ${result.added}. ${triaged}${auto}`)
    } catch (e) {
      await client.sendMessage(update.message!.chat.id, `Не удалось разобрать почту: ${e instanceof Error ? e.message : String(e)}`)
    }
    return
  }
  if (text === '/today') {
    const date = demoToday()
    console.log(`[today] tenant=${opts.tenantId} date=${date}`)
    const snapshot = todaySnapshot(db, opts.tenantId, date)
    await client.sendMessage(update.message!.chat.id, renderToday(snapshot))
    return
  }
  if (text === '/protocols') {
    const rows = db.prepare(
      'SELECT protocol_no, meeting_id, status, summary FROM protocol WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 10',
    ).all(opts.tenantId) as { meeting_id: string; status: string; summary: string }[]
    const body = rows.length ? rows.map((r) => `• №${r.protocol_no ?? '—'} [${r.status}] ${r.summary.slice(0, 80)}`).join('\n') : 'протоколов нет'
    await client.sendMessage(update.message!.chat.id, `Протоколы:\n${body}`)
    return
  }
  if (text === '/decisions') {
    const rows = pendingDecisions(db, opts.tenantId, 10)
    const body = rows.length ? rows.map((r, i) => `${i + 1}) [${r.action}] ${r.subject}`).join('\n') : 'решений нет'
    const keyboard = rows.map((r, i) => [
      { text: `✅ ${i + 1}`, callback_data: `approve:${r.id}` },
      { text: `❌ ${i + 1}`, callback_data: `reject:${r.id}` },
    ])
    await client.sendMessage(update.message!.chat.id, `Ждут решения:\n${body}`, {
      replyMarkup: { inline_keyboard: keyboard },
    })
    return
  }
  if (text === '/protocol_status' || text?.startsWith('/protocol_status ')) {
    const protocolId = text.slice('/protocol_status'.length).trim() || (db.prepare("SELECT id FROM protocol WHERE tenant_id = ? AND status = 'approved' ORDER BY created_at DESC LIMIT 1").get(opts.tenantId) as { id: string } | undefined)?.id
    if (!protocolId) {
      await client.sendMessage(update.message!.chat.id, 'Утверждённых протоколов нет.')
      return
    }
    await client.sendMessage(update.message!.chat.id, summaryForProtocol(db, protocolId, opts.tenantId))
    return
  }
  if (text === '/stats') {
    const { savedStats } = await import('../core/stats.ts')
    const stats = savedStats(db, opts.tenantId)
    const last = stats.weekly.at(-1)
    await client.sendMessage(
      update.message!.chat.id,
      `Сэкономлено: ${stats.savedHours} ч\nПисем обработано: ${stats.emailsHandled}\nПротоколов: ${stats.protocols}\nАгентских задач: ${stats.agentTasksDone}` +
      (last ? `\nЗа ${last.label}: ${last.hours} ч` : ''),
    )
    return
  }

  if (text?.startsWith('/pause')) {
    const minutes = Number(text.split(/\s+/)[1] ?? 60)
    const until = pauseNotifications(db, Number.isFinite(minutes) ? minutes : 60)
    await client.sendMessage(update.message!.chat.id, `Пауза до ${until.slice(11, 16)} UTC. Напоминания не приходят.`)
    return
  }
  if (text === '/resume') {
    resumeNotifications(db)
    await client.sendMessage(update.message!.chat.id, 'Пауза снята, напоминания вернутся.')
    return
  }
  if (text?.startsWith('/send')) {
    const parsed = parseSendCommand(text)
    if (!parsed) {
      await client.sendMessage(update.message!.chat.id, 'Формат: /send кому@example.com | Тема | Текст письма')
      return
    }
    try {
      const { MailClient } = await import('../connectors/mail.ts')
      const sent = await new MailClient().sendMail(parsed)
      await client.sendMessage(update.message!.chat.id, `Письмо отправлено на ${sent.to}`)
    } catch (e) {
      await client.sendMessage(update.message!.chat.id, `Не отправилось: ${e instanceof Error ? e.message : String(e)}`)
    }
    return
  }

  const message = update.message
  if (!message) return
  const chat = message.chat.id

  if (text && !text.startsWith('/')) {
    const pending = pendingWording(db, String(chat))
    if (pending) {
      const row = saveWordingDraft(db, pending.id, text)
      const task = row ? db.prepare('SELECT title FROM task WHERE id = ?').get(row.task_id) as { title: string } | undefined : undefined
      if (row && task) {
        const managerRow = db.prepare("SELECT value FROM app_setting WHERE key = 'followup:manager_chat'").get() as { value: string } | undefined
        const managerChat = managerRow?.value ?? process.env.TELEGRAM_CHAT_ID ?? String(chat)
        await client.sendMessage(chat, 'Спасибо, отправил руководителю на согласование.')
        await client.sendMessage(managerChat, `Согласовать изменение задачи?\n\nБыло: ${task.title}\nСтало: ${text}`, {
          replyMarkup: { inline_keyboard: [[
            { text: '✅ Согласовать', callback_data: `wordingapprove:${row.id}` },
            { text: '❌ Отклонить', callback_data: `wordingreject:${row.id}` },
          ]] },
        })
      }
      return
    }
    await chatReply(db, client, chat, opts.tenantId, text)
    return
  }

  const voice = message.voice ?? message.audio
  if (voice) {
    try {
      await client.sendMessage(chat, '🎤 слушаю…')
      const path = await client.downloadFile(voice.file_id, '.tmp/telegram')
      const transcript = await transcribeToText(path)
      if (!transcript) {
        await client.sendMessage(chat, 'Не разобрал речь, попробуйте ещё раз.')
        return
      }
      await client.sendMessage(chat, `🎤 ${transcript}`)
      await chatReply(db, client, chat, opts.tenantId, transcript)
    } catch (e) {
      await client.sendMessage(chat, `Голос не расшифровал: ${e instanceof Error ? e.message : String(e)}`)
    }
    return
  }

  const file = message.document?.file_id ?? message.photo?.at(-1)?.file_id
  if (file) {
    try {
      const path = await client.downloadFile(file, '.tmp/telegram')
      const name = basename(path)
      const isImage = Boolean(message.photo) || /\.(png|jpe?g|webp|gif)$/i.test(name)
      if (isImage) {
        const { describeImage } = await import('../agent/vision.ts')
        const vision = await describeImage(path)
        await client.sendMessage(chat, `🖼 ${vision}`)
        await chatReply(db, client, chat, opts.tenantId, `Пользователь прислал изображение. Распознанное содержимое:\n${vision}`)
        return
      }
      if (message.document && /\.(txt|md|csv|json|log)$/i.test(name)) {
        const content = readFileSync(path, 'utf8').slice(0, 4000)
        await chatReply(db, client, chat, opts.tenantId, `Содержимое файла ${name}:\n${content}`)
        return
      }
      await client.sendMessage(chat, `📎 принял файл: ${name}`)
      if (message.photo) {
        await client.sendMessage(chat, 'Изображения пока не распознаю — пришли текст или голосовое.')
      }
    } catch (e) {
      await client.sendMessage(chat, `Файл не скачался: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}


