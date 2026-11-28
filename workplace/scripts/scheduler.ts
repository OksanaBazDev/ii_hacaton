// Демон расписания: утренний дайджест, вечерний итог, очередь агентских задач.
import { openDb } from '../src/db.ts'
import { TelegramClient } from '../src/connectors/telegram.ts'
import { sendDigest, buildDigestForTenant } from '../src/api/telegram.ts'
import { pickAgentTasks, runAgentTask } from '../src/agent/tasks/runner.ts'
import { DEFAULT_SCHEDULES, runSchedulerTick, type SchedulerJob } from '../src/core/scheduler.ts'
import { loadSchedulerConfig, type SchedulerConfig } from '../src/core/scheduler-config.ts'
import { dueTasks, renderDueMessage } from '../src/core/deadlines.ts'
import { isPaused } from '../src/core/notifications.ts'
import { buildEveningSummary, buildWeeklySummary } from '../src/core/reports.ts'

const db = openDb(process.env.WORKPLACE_DB ?? 'workplace.db')
const token = process.env.TELEGRAM_BOT_TOKEN
const chatId = process.env.TELEGRAM_CHAT_ID ?? process.env.TELEGRAM_OWNER_CHAT_ID
const tenantId = process.argv[2] ?? 'develonica'
if (!token || !chatId) throw new Error('нужны TELEGRAM_BOT_TOKEN и TELEGRAM_OWNER_CHAT_ID')

const client = new TelegramClient({ token })

// На стенде нет корпоративного Exchange (EWS): задача calendar-invites падает на каждом тике.
// В демо-режиме (DEMO_TODAY / DEMO_MODE=1) не запускаем её вовсе, рабочий режим не меняем.
const DEMO_MODE = Boolean(process.env.DEMO_TODAY) || process.env.DEMO_MODE === '1'
if (DEMO_MODE) console.log('демо-режим: задача calendar-invites (EWS) отключена')

function buildJobs(cfg: SchedulerConfig): SchedulerJob[] {
  const workdays = { days: 'workdays' as const, weekdays: cfg.workdays }
  const jobs: SchedulerJob[] = [
  {
    id: 'morning',
    schedule: { at: cfg.morning, tz: cfg.tz, ...workdays },
    run: async () => { await sendDigest(db, client, { tenantId, chatId, date: process.env.DEMO_TODAY || undefined }) },
  },
  {
    id: 'evening',
    schedule: { at: cfg.evening, tz: cfg.tz, ...workdays },
    run: async () => { await client.sendMessage(chatId, await buildEveningSummary(db, tenantId)) },
  },
  {
    id: 'weekly',
    schedule: { at: cfg.weekly, tz: cfg.tz, days: 'all', weekdays: [5] },
    run: async () => { await client.sendMessage(chatId, await buildWeeklySummary(db, tenantId)) },
  },
  {
    id: 'deadlines',
    schedule: { at: cfg.deadlines, tz: cfg.tz, ...workdays },
    run: async () => {
      const date = process.env.DEMO_TODAY || new Date().toISOString().slice(0, 10)
      const message = renderDueMessage(dueTasks(db, tenantId, date))
      if (message) await client.sendMessage(chatId, message)
    },
  },
  {
    id: 'protocol-reminders',
    schedule: { at: '09:15', tz: cfg.tz, ...workdays },
    run: async () => {
      const date = process.env.DEMO_TODAY || new Date().toISOString().slice(0, 10)
      const tomorrow = new Date(new Date(`${date}T00:00:00Z`).getTime() + 86_400_000).toISOString().slice(0, 10)
      const demoChat = (db.prepare("SELECT value FROM app_setting WHERE key = 'followup:demo_chat'").get() as { value: string } | undefined)?.value
      const target = demoChat ?? chatId
      const rows = db.prepare(
        `SELECT t.title, t.assignee_name, t.due, f.role FROM task t
         LEFT JOIN protocol_followup f ON f.task_id = t.id
         WHERE t.tenant_id = ? AND t.status NOT IN ('done','cancelled') AND t.source_protocol_id IS NOT NULL
           AND t.due IS NOT NULL AND substr(t.due, 1, 10) <= ?
         ORDER BY t.due ASC LIMIT 20`,
      ).all(tenantId, tomorrow) as { title: string; assignee_name: string | null; due: string; role: string | null }[]
      for (const row of rows) {
        const overdue = row.due.slice(0, 10) < date
        const line = `${overdue ? 'Просрочено' : 'Напоминание'}${row.role ? ` для ${row.role}` : ''}: ${row.title}\nСрок: ${row.due.slice(8, 10)}.${row.due.slice(5, 7)}`
        await client.sendMessage(target, line)
        if (overdue && String(target) !== String(chatId)) await client.sendMessage(chatId, line)
      }
    },
  },
  {
    id: 'calendar-invites',
    schedule: { at: '09:20', tz: cfg.tz, ...workdays },
    run: async () => {
      const { CalendarEwsClient } = await import('../src/connectors/calendar-ews.ts')
      const { scanInvites } = await import('../src/core/calendar-invites.ts')
      const { loadCalendarAutonomy, autoRespondInvites } = await import('../src/core/calendar-autonomy.ts')
      const events = await new CalendarEwsClient().fetchEvents(7)
      const owner = process.env.CALENDAR_OWNER_EMAIL ?? process.env.OUTBOX_TO ?? 'ivan.kotelnikov@develonica.ru'
      const res = scanInvites(db, tenantId, events, owner)
      const auto = await autoRespondInvites(db, res.items, loadCalendarAutonomy(db))
      if (res.decisions > 0) {
        await client.sendMessage(chatId, `Новые приглашения: ${res.decisions}. Автоответов: ${auto.sent}, ошибок: ${auto.failed}. Варианты — в очереди решений.`)
      }
    },
  },
  {
    id: 'agent-queue',
    schedule: { at: cfg.queue, tz: cfg.tz, ...workdays },
    run: async () => {
      for (const task of pickAgentTasks(db, tenantId, 3)) {
        await runAgentTask(db, task.id)
      }
    },
  },
  ]
  // Демо-стенд без Exchange: EWS-задача не должна выполняться и шуметь ошибками.
  if (DEMO_MODE) return jobs.filter((job) => job.id !== 'calendar-invites')
  return jobs
}

console.log('планировщик запущен, тенант', tenantId)
const tick = async () => {
  try {
    const res = await runSchedulerTick(db, { jobs: buildJobs(loadSchedulerConfig(db)), paused: () => isPaused(db) })
    if (res.fired.length > 0) console.log('выполнено:', res.fired.join(', '))
    if (res.paused.length > 0) console.log('на паузе:', res.paused.join(', '))
    if (res.failed.length > 0) console.error('ошибки:', res.failed.join(', '))
  } catch (e) {
    console.error('тик упал:', e instanceof Error ? e.message : e)
  }
}

await tick()
setInterval(tick, 60_000)
