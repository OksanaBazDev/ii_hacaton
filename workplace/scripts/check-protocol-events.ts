import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const events = db.prepare(
  "SELECT payload, created_at FROM telemetry_event WHERE type = 'protocol.event_created' ORDER BY id DESC",
).all() as { payload: string; created_at: string }[]
console.log('события из протоколов:', events)
const calendar = db.prepare(
  "SELECT summary, start_at, end_at FROM calendar_event WHERE start_at LIKE '2026-11-05%' OR summary LIKE '%Казн%'",
).all()
console.log('в календаре:', calendar)
db.close()
