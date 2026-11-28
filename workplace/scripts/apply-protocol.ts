import { openDb } from '../src/db.ts'
import { applyProtocol } from '../src/tasks/from-protocol.ts'

const db = openDb('workplace.db')
const row = db.prepare('SELECT id, tenant_id, meeting_id FROM protocol ORDER BY created_at DESC LIMIT 1').get() as
  | { id: string; tenant_id: string; meeting_id: string }
  | undefined
if (!row) {
  console.log('протоколов нет — сначала scripts/protocol.ts')
  process.exit(0)
}
const res = applyProtocol(db, row.id, row.tenant_id)
console.log('протокол:', row.id, 'встреча:', row.meeting_id)
console.log(res)
console.log('задачи:', db.prepare('SELECT title, assignee_name, due, status FROM task WHERE source_protocol_id = ?').all(row.id))
const outbox = db.prepare('SELECT subject, status, length(body) AS len FROM outbox ORDER BY created_at DESC LIMIT 1').get()
console.log('письмо:', outbox)
db.close()
