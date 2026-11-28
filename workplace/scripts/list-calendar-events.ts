import { CalendarEwsClient } from '../src/connectors/calendar-ews.ts'

const client = new CalendarEwsClient()
const events = await client.fetchEvents(21)
for (const e of events) console.log(e.start, '|', e.summary)
