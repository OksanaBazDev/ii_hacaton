// Импорт календаря из ICS в базу.
import { readFileSync } from 'node:fs'
import { openDb } from '../src/db.ts'
import { parseIcs } from '../src/ingest/calendar.ts'
import { importCalendarEvents, eventsForDay } from '../src/ingest/calendar-store.ts'

const db = openDb('workplace.db')
const tenant = process.argv[2] ?? 'develonica'
const path = process.argv[3] ?? 'tests/fixtures/calendar.ics'
const events = parseIcs(readFileSync(path, 'utf8'))
const res = importCalendarEvents(db, events, tenant)
console.log('событий в файле:', events.length, 'импортировано:', res.imported, 'дублей:', res.duplicates)

const day = process.argv[4]
if (day) console.log(day, eventsForDay(db, tenant, day).map((e) => `${e.start} ${e.summary}`))
db.close()
