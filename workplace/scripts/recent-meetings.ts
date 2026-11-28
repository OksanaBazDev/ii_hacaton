import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const rows = db.prepare(
  `SELECT m.id, m.title, m.started_at,
     (SELECT COUNT(1) FROM segment s WHERE s.meeting_id = m.id) AS n
   FROM meeting m WHERE m.tenant_id = 'develonica'
   ORDER BY m.started_at DESC LIMIT 10`,
).all() as { id: string; title: string; started_at: string; n: number }[]
for (const r of rows) console.log(r.started_at, r.n, r.id, r.title.slice(0, 40))
db.close()
