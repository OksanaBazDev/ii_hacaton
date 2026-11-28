// Синхронизация календаря из EWS в базу.
import { openDb } from '../src/db.ts'
import { CalendarEwsClient } from '../src/connectors/calendar-ews.ts'
import { importCalendarEvents, eventsForDay } from '../src/ingest/calendar-store.ts'

const db = openDb('workplace.db')
const tenant = process.argv[2] ?? 'develonica'
const days = Number(process.argv[3] ?? 7)
const client = new CalendarEwsClient()

const events = await client.fetchEvents(days)
const res = importCalendarEvents(db, events, tenant)
console.log('событий получено:', events.length, 'импортировано:', res.imported, 'дублей:', res.duplicates)

const today = new Date().toISOString().slice(0, 10)
for (const e of eventsForDay(db, tenant, today)) {
  console.log(today, e.start, e.end, e.summary, e.categories.join(','))
}
db.close()
