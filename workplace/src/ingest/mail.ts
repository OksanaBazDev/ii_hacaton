// FILE: workplace/src/ingest/mail.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Импорт писем в единую воронку сигналов.
//   SCOPE: маппинг MailMessage → SourceSignal, дедуп, статистика.
//   DEPENDS: src/connectors/mail.ts, src/ingest/signals.ts
//   LINKS: docs/implementation-plan.md (M2)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import type { MailClient, MailMessage } from '../connectors/mail.ts'
import { storeSignal } from './signals.ts'

export interface MailIngestResult {
  fetched: number
  stored: number
  duplicates: number
}

export function mailToSignal(message: MailMessage, tenantId: string) {
  return {
    channel: 'mail' as const,
    externalId: message.id,
    tenantId,
    author: message.from_email || message.from_name,
    subject: message.subject,
    body: message.body,
    receivedAt: message.received,
    meta: {
      fromName: message.from_name,
      to: message.to,
      isRead: message.is_read,
      folder: message.folder,
    },
  }
}

export function ingestMailMessages(db: Db, messages: MailMessage[], tenantId: string): MailIngestResult {
  let stored = 0
  let duplicates = 0
  for (const message of messages) {
    const result = storeSignal(db, mailToSignal(message, tenantId))
    if (result.isNew) stored++
    else duplicates++
  }
  return { fetched: messages.length, stored, duplicates }
}

export async function ingestInbox(
  db: Db,
  client: MailClient,
  opts: { tenantId: string; limit?: number },
): Promise<MailIngestResult> {
  const messages = await client.fetchInbox({ limit: opts.limit ?? 20 })
  return ingestMailMessages(db, messages, opts.tenantId)
}
