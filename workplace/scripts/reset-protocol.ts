import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const meetingId = process.argv[2] ?? '73cfcc2c-4e9a-4338-ab76-f526b9d88419'
const info = db.prepare("UPDATE protocol SET status = 'proposed' WHERE meeting_id = ?").run(meetingId)
console.log('сброшено протоколов:', info.changes)
db.close()
