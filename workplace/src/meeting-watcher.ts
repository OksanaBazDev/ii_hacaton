// FILE: workplace/src/meeting-watcher.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Автоматический watcher встреч meeting-recorder: ready → импорт → протокол → Telegram.
//   SCOPE: таблица meeting_watcher, идемпотентный обход, импорт сегментов, runProtocol, sendProtocol.
//   DEPENDS: src/db.ts, src/importer.ts, src/agent/tasks/protocol.ts, src/api/telegram.ts
//   LINKS: scripts/meeting-watcher.ts, deploy/docker-compose.yml
// END_MODULE_CONTRACT

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Db } from './db.ts'
import { importMeeting } from './importer.ts'
import { runProtocol } from './agent/tasks/protocol.ts'
import type { ProtocolRunner } from './agent/tasks/protocol.ts'

export interface WatcherOptions {
  db: Db
  meetingsRoot: string
  tenantId: string
  chatId?: string | null
  limit?: number
  dryRun?: boolean
  runner?: ProtocolRunner
  send?: (protocolId: string) => Promise<number>
  onLog?: (line: string) => void
}

export interface WatcherResult {
  scanned: number
  ready: number
  imported: number
  protocols: number
  sent: number
  skipped: number
  errors: { meetingId: string; error: string }[]
}

interface MeetingMeta {
  id?: string
  title?: string
  status?: string
  started_at?: string
}

function ensureWatcherTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS meeting_watcher (
    meeting_id  TEXT PRIMARY KEY,
    folder      TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'new',
    protocol_id TEXT,
    message_id  INTEGER,
    attempts    INTEGER NOT NULL DEFAULT 0,
    last_error  TEXT,
    updated_at  TEXT NOT NULL
  )`)
}

function readMeta(folder: string): MeetingMeta | null {
  try {
    const raw = JSON.parse(readFileSync(join(folder, 'meeting.json'), 'utf8')) as { meeting?: MeetingMeta } & MeetingMeta
    const meta = raw.meeting ?? raw
    return meta.id ? meta : null
  } catch {
    return null
  }
}

export function listReadyMeetings(root: string): { folder: string; meta: MeetingMeta }[] {
  if (!existsSync(root)) return []
  const out: { folder: string; meta: MeetingMeta }[] = []
  for (const name of readdirSync(root)) {
    const folder = join(root, name)
    if (!existsSync(join(folder, 'meeting.json'))) continue
    if (!existsSync(join(folder, 'transcript', 'segments.jsonl'))) continue
    const meta = readMeta(folder)
    if (!meta || meta.status !== 'ready') continue
    out.push({ folder, meta })
  }
  return out.sort((a, b) => (a.meta.started_at ?? '').localeCompare(b.meta.started_at ?? ''))
}

export async function runMeetingWatcher(opts: WatcherOptions): Promise<WatcherResult> {
  ensureWatcherTable(opts.db)
  const log = opts.onLog ?? (() => {})
  const result: WatcherResult = { scanned: 0, ready: 0, imported: 0, protocols: 0, sent: 0, skipped: 0, errors: [] }
  const meetings = listReadyMeetings(opts.meetingsRoot)
  result.scanned = meetings.length
  result.ready = meetings.length
  const limit = opts.limit && opts.limit > 0 ? opts.limit : meetings.length

  for (const meeting of meetings.slice(0, limit)) {
    const meetingId = meeting.meta.id!
    const state = opts.db.prepare('SELECT status, protocol_id, message_id, attempts FROM meeting_watcher WHERE meeting_id = ?').get(meetingId) as
      | { status: string; protocol_id: string | null; message_id: number | null; attempts: number }
      | undefined
    if (state?.status === 'done') {
      const linked = state.protocol_id
        ? opts.db.prepare('SELECT 1 FROM protocol WHERE id = ?').get(state.protocol_id)
        : null
      if (linked) {
        result.skipped++
        continue
      }
      // state говорит done, но протокол удалён/потерян — обрабатываем заново
      log(`reset stale done ${meetingId}`)
    }
    // Не долбим бесконечно одну и ту же сломанную встречу.
    if (state?.status === 'error' && state.attempts >= 3) {
      result.skipped++
      log(`skip ${meetingId}: попыток ${state.attempts}`)
      continue
    }

    opts.db.prepare(
      `INSERT INTO meeting_watcher(meeting_id, folder, status, attempts, updated_at)
       VALUES (?, ?, 'processing', COALESCE((SELECT attempts FROM meeting_watcher WHERE meeting_id = ?), 0), ?)
       ON CONFLICT(meeting_id) DO UPDATE SET status = 'processing', folder = excluded.folder, updated_at = excluded.updated_at`,
    ).run(meetingId, meeting.folder, meetingId, new Date().toISOString())

    try {
      await importMeeting(opts.db, meeting.folder, { tenantId: opts.tenantId })
      result.imported++
      log(`imported ${meetingId}`)

      const existing = opts.db.prepare('SELECT id, status FROM protocol WHERE meeting_id = ? AND tenant_id = ?').get(meetingId, opts.tenantId) as
        | { id: string; status: string }
        | undefined
      let protocolId = existing?.id
      let protocolStatus = existing?.status

      // Утверждённый протокол уже обработан вручную — не перегенерируем и не спамим.
      if (!protocolId || protocolStatus !== 'approved') {
        const generated = await runProtocol(opts.db, meetingId, { tenantId: opts.tenantId, runner: opts.runner })
        const generatedRow = opts.db.prepare('SELECT id FROM protocol WHERE meeting_id = ? AND tenant_id = ?').get(meetingId, opts.tenantId) as { id: string } | undefined
        protocolId = generatedRow?.id ?? existing?.id
        if (!protocolId) throw new Error('протокол не сохранился')
        protocolStatus = 'proposed'
        result.protocols++
        log(`protocol ${protocolId} (${generated.chunks} chunks)`) 
      }

      if (protocolStatus === 'approved') {
        opts.db.prepare(
          "UPDATE meeting_watcher SET status = 'done', protocol_id = ?, updated_at = ? WHERE meeting_id = ?",
        ).run(protocolId, new Date().toISOString(), meetingId)
        result.skipped++
        continue
      }

      let messageId: number | null = null
      if (!opts.dryRun) {
        if (opts.send) messageId = await opts.send(protocolId)
        else if (opts.chatId) {
          const { TelegramClient } = await import('./connectors/telegram.ts')
          const { sendProtocol } = await import('./api/telegram.ts')
          const token = process.env.TELEGRAM_BOT_TOKEN ?? ''
          if (!token) throw new Error('нет TELEGRAM_BOT_TOKEN')
          const client = new TelegramClient({ token })
          const sent = await sendProtocol(opts.db, client, { protocolId, chatId: opts.chatId })
          messageId = sent.message_id
        } else {
          throw new Error('нет chatId для отправки протокола')
        }
        result.sent++
      }

      opts.db.prepare(
        "UPDATE meeting_watcher SET status = 'done', protocol_id = ?, message_id = ?, last_error = NULL, updated_at = ? WHERE meeting_id = ?",
      ).run(protocolId, messageId, new Date().toISOString(), meetingId)
      log(`sent ${meetingId} protocol=${protocolId} message=${messageId ?? 'dry'}`)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      result.errors.push({ meetingId, error: message })
      opts.db.prepare(
        "UPDATE meeting_watcher SET status = 'error', attempts = attempts + 1, last_error = ?, updated_at = ? WHERE meeting_id = ?",
      ).run(message.slice(0, 1000), new Date().toISOString(), meetingId)
      log(`error ${meetingId}: ${message}`)
    }
  }
  return result
}
