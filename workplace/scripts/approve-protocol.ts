// Утверждение протокола с записью встреч в календарь (живой прогон).
import { openDb } from '../src/db.ts'
import { applyProtocol } from '../src/tasks/from-protocol.ts'

const db = openDb('workplace.db')
let protocolId = process.argv[2]
if (!protocolId) {
  const row = db.prepare("SELECT id FROM protocol WHERE status = 'proposed' ORDER BY created_at DESC LIMIT 1").get() as { id: string } | undefined
  if (!row) throw new Error('нет протоколов в статусе proposed')
  protocolId = row.id
}
console.log('протокол:', protocolId)

process.env.CALENDAR_WRITE = '1'
const result = await applyProtocol(db, protocolId, 'develonica')
console.log('результат:', result)

const events = db.prepare(
  "SELECT payload, created_at FROM telemetry_event WHERE type = 'protocol.event_created' ORDER BY id DESC LIMIT 5",
).all() as { payload: string; created_at: string }[]
console.log('события из протокола:', events)
db.close()
