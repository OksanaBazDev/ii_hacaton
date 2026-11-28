// Проверка события, созданного из протокола, и удаление.
import { openDb } from '../src/db.ts'
import { CalendarEwsClient } from '../src/connectors/calendar-ews.ts'

const db = openDb('workplace.db')
const row = db.prepare(
  "SELECT payload FROM telemetry_event WHERE type = 'protocol.event_created' ORDER BY id DESC LIMIT 1",
).get() as { payload: string } | undefined
console.log('telemetry:', row?.payload)
const payload = row ? (JSON.parse(row.payload) as { id?: string; title?: string; start?: string }) : {}
db.close()

const client = new CalendarEwsClient()
const events = await client.fetchEvents(14)
const found = events.filter((e) => payload.title && e.summary.includes(payload.title.slice(0, 12)))
console.log('найдено в календаре:', found.map((e) => `${e.summary} ${e.start}`))

if (payload.id) {
  await client.deleteEvent(payload.id)
  console.log('удалено:', payload.id.slice(0, 20) + '…')
  const after = await client.fetchEvents(14)
  const still = after.filter((e) => payload.title && e.summary.includes(payload.title.slice(0, 12)))
  console.log('после удаления найдено:', still.length)
}
