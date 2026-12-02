import type { Db } from '../db.ts'
import { listMail } from '../connectors/yandex.ts'
import { storeSignal } from '../ingest/signals.ts'
import { triageSignals } from '../agent/tasks/triage.ts'
import { runSafeAutopilot } from './autopilot.ts'

export interface MailSyncResult {
  folder: string
  fetched: number
  added: number
  triaged: { signals: number; decisions: number; guardOverrides: number } | { error: string } | null
  autopilot?: { ignored: number; summarized: number; tasks: number; meetings: number; skipped: number; errors: string[] }
}

/**
 * On-demand mailbox sync. Reads only the configured folder (DemoMail by default),
 * stores new messages and triages only newly added signals.
 */
export async function syncMailbox(db: Db, tenantId: string, options: { folder?: string; limit?: number } = {}): Promise<MailSyncResult> {
  const folder = options.folder ?? process.env.YANDEX_MAIL_FOLDER ?? 'inbox'
  const messages = listMail({ limit: options.limit ?? 30, folder })
  let added = 0
  for (const message of messages) {
    const signal = storeSignal(db, {
      channel: 'mail',
      externalId: message.messageId ?? `yandex:${message.uid}`,
      tenantId,
      author: message.from,
      subject: message.subject,
      body: message.body || message.preview,
      receivedAt: message.date,
    })
    if (signal.isNew) added++
  }

  let triaged: MailSyncResult['triaged'] = null
  if (added > 0) {
    try {
      const result = await triageSignals(db, { tenantId, limit: 30, batchSize: 5 })
      triaged = { signals: result.signals, decisions: result.decisions.length, guardOverrides: result.guardOverrides }
    } catch (error) {
      triaged = { error: error instanceof Error ? error.message : String(error) }
    }
  }
  const auto = await runSafeAutopilot(db, tenantId)
  return { folder, fetched: messages.length, added, triaged, autopilot: { ignored: auto.ignored, summarized: auto.summarized, tasks: auto.tasks, meetings: auto.meetings, skipped: auto.skipped, errors: auto.errors } }
}
