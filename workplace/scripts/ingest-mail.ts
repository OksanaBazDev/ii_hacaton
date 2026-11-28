// Импорт реальной почты из контейнера в базу рабочего места.
import { openDb } from '../src/db.ts'
import { MailClient } from '../src/connectors/mail.ts'
import { ingestInbox } from '../src/ingest/mail.ts'

const db = openDb('workplace.db')
const client = new MailClient()
const tenant = process.argv[2] ?? 'develonica'
const limit = Number(process.argv[3] ?? 20)

const res = await ingestInbox(db, client, { tenantId: tenant, limit })
console.log(res)

const rows = db.prepare(
  'SELECT subject, author, received_at FROM source_signal WHERE tenant_id = ? ORDER BY received_at DESC LIMIT 5',
).all(tenant) as { subject: string; author: string; received_at: string }[]
console.log(rows)
db.close()
