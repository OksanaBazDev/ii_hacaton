// Прогон протокола по реальной встрече.
import { openDb } from '../src/db.ts'
import { runProtocol } from '../src/agent/tasks/protocol.ts'

const db = openDb('workplace.db')
const meetingId = process.argv[2]
if (!meetingId) {
  const rows = db.prepare(
    `SELECT m.id, m.title, COUNT(s.id) AS n FROM meeting m JOIN segment s ON s.meeting_id = m.id
     GROUP BY m.id ORDER BY n ASC LIMIT 5`,
  ).all()
  console.log('выбери встречу:', rows)
  process.exit(0)
}

const tenant = process.argv[3] ?? 'develonica'
const res = await runProtocol(db, meetingId, { tenantId: tenant, maxSegments: Number(process.argv[4] ?? 120) })
console.log('кусков:', res.chunks, 'отброшено цитат:', res.dropped, 'мс:', res.ms)
console.log('саммари:', res.protocol.summary.slice(0, 400))
console.log('решений:', res.protocol.decisions.length, 'задач:', res.protocol.tasks.length, 'обещаний:', res.protocol.obligations.length, 'встреч:', res.protocol.meetings.length)
for (const m of res.protocol.meetings) console.log(' 📅', m.title, '|', m.when ?? '—', '|', m.quote.slice(0, 60))
for (const d of res.protocol.decisions.slice(0, 3)) console.log(' -', d.text, '|', d.quote.slice(0, 80))
for (const t of res.protocol.tasks.slice(0, 3)) console.log(' *', t.title, '|', t.assignee ?? '—', '|', t.quote.slice(0, 60))
db.close()
