import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const rows = db.prepare(
  `SELECT m.id, m.title, m.tenant_id, COUNT(s.id) AS n
   FROM meeting m JOIN segment s ON s.meeting_id = m.id
   GROUP BY m.id ORDER BY n ASC LIMIT 15`,
).all()
for (const r of rows) console.log(r.n, r.tenant_id, r.id, String(r.title).slice(0, 50))
db.close()
