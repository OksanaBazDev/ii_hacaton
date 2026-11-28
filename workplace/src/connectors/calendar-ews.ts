// FILE: workplace/src/connectors/calendar-ews.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Чтение календаря из контейнера mail-merge-sync (EWS).
//   SCOPE: доставка скрипта, вызов docker exec, разбор событий, фильтр заглушек.
//   DEPENDS: docker CLI, vendor/mail_bridge/fetch_calendar.py, src/ingest/calendar.ts
//   LINKS: docs/implementation-plan.md (M4d)
// END_MODULE_CONTRACT

import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CalendarEvent } from '../ingest/calendar.ts'

const here = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(here, '..', '..', 'vendor', 'mail_bridge', 'fetch_calendar.py')
const TARGET = '/app/mail_bridge/fetch_calendar.py'
const SCRIPT_WRITE = join(here, '..', '..', 'vendor', 'mail_bridge', 'create_event.py')
const TARGET_WRITE = '/app/mail_bridge/create_event.py'
const SCRIPT_RESPOND = join(here, '..', '..', 'vendor', 'mail_bridge', 'respond_calendar.py')
const TARGET_RESPOND = '/app/mail_bridge/respond_calendar.py'

export interface RawCalendarRow {
  uid: string
  summary: string
  start: string | null
  end: string | null
  categories: string[]
  organizer: string | null
  attendees: string[]
  recurring: boolean
  location: string | null
  link?: string | null
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(' ')}: ${stderr || err.message}`))
      else resolve(stdout)
    })
  })
}

export function isPlaceholder(row: Pick<RawCalendarRow, 'summary' | 'categories'>): boolean {
  const categories = row.categories ?? []
  return categories.includes('TR_SYNC') || (row.summary ?? '').trim().startsWith('[TR]')
}

export function toCalendarEvent(row: RawCalendarRow): CalendarEvent | null {
  if (!row.start || !row.end) return null
  const placeholder = isPlaceholder(row)
  return {
    uid: row.uid,
    summary: row.summary,
    start: row.start,
    end: row.end,
    categories: row.categories ?? [],
    organizer: row.organizer ?? undefined,
    attendees: row.attendees ?? [],
    recurring: Boolean(row.recurring),
    ...(row.link ? { link: row.link } : {}),
    ...(placeholder ? { placeholder: true } : {}),
  }
}

export class CalendarEwsClient {
  container: string
  mailbox: string
  private prepared = false

  constructor(opts: { container?: string; mailbox?: string } = {}) {
    this.container = opts.container ?? process.env.MAIL_CONTAINER ?? 'mail-merge-sync-mail-merge-sync-1'
    this.mailbox = opts.mailbox ?? process.env.MAIL_MAILBOX ?? 'mailbox_develonica'
  }

  private async prepare(): Promise<void> {
    if (this.prepared) return
    await run('docker', ['exec', this.container, 'mkdir', '-p', '/app/mail_bridge'], 30_000)
    await run('docker', ['cp', SCRIPT, `${this.container}:${TARGET}`], 30_000)
    this.prepared = true
  }

  async fetchEvents(days = 7, back = 0): Promise<CalendarEvent[]> {
    await this.prepare()
    const args = ['exec', this.container, 'python', TARGET, '--mailbox', this.mailbox, '--days', String(days)]
    if (back > 0) args.push('--back', String(back))
    const out = await run('docker', args, 180_000)
    const events: CalendarEvent[] = []
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) continue
      const parsed = JSON.parse(trimmed) as RawCalendarRow & { error?: string }
      if (parsed.error) throw new Error(`calendar: ${parsed.error}`)
      const event = toCalendarEvent(parsed)
      if (event) events.push(event)
    }
    return events
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    try {
      const events = await this.fetchEvents(1)
      return { ok: true, detail: `событий на день: ${events.length}` }
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) }
    }
  }

  async createEvent(input: { subject: string; start: string; end: string; body?: string; tz?: string }): Promise<{ id: string; start: string; end: string }> {
    await this.prepare()
    await run('docker', ['cp', SCRIPT_WRITE, `${this.container}:${TARGET_WRITE}`], 30_000)
    const out = await run(
      'docker',
      ['exec', this.container, 'python', TARGET_WRITE, '--mailbox', this.mailbox,
        '--action', 'create', '--subject', input.subject, '--body', input.body ?? '',
        '--start', input.start, '--end', input.end, '--tz', input.tz ?? 'Europe/Moscow'],
      120_000,
    )
    return JSON.parse(out.trim().split(/\r?\n/).pop() ?? '{}') as { id: string; start: string; end: string }
  }

  async respond(input: { uid: string; action: 'accept' | 'decline' | 'tentative'; proposedStart?: string; proposedEnd?: string; comment?: string }): Promise<{ ok: boolean }> {
    await this.prepare()
    await run('docker', ['cp', SCRIPT_RESPOND, `${this.container}:${TARGET_RESPOND}`], 30_000)
    const args = [
      'exec', this.container, 'python', TARGET_RESPOND,
      '--mailbox', this.mailbox, '--uid', input.uid, '--action', input.action,
    ]
    if (input.proposedStart && input.proposedEnd) args.push('--propose-start', input.proposedStart, '--propose-end', input.proposedEnd)
    if (input.comment) args.push('--comment', input.comment)
    const out = await run('docker', args, 120_000)
    return JSON.parse(out.trim().split(/\r?\n/).pop() ?? '{}') as { ok: boolean }
  }

  async deleteEvent(id: string): Promise<void> {    await this.prepare()
    await run('docker', ['cp', SCRIPT_WRITE, `${this.container}:${TARGET_WRITE}`], 30_000)
    await run(
      'docker',
      ['exec', this.container, 'python', TARGET_WRITE, '--mailbox', this.mailbox, '--action', 'delete', '--id', id],
      120_000,
    )
  }
}
