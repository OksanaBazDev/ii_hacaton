import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const total = (db.prepare('SELECT COUNT(*) AS n FROM meeting').get() as { n: number }).n
const done = (db.prepare('SELECT COUNT(DISTINCT meeting_id) AS n FROM extract').get() as { n: number }).n
const noExtract = db.prepare(`SELECT m.title, m.started_at FROM meeting m
  WHERE NOT EXISTS (SELECT 1 FROM extract e WHERE e.meeting_id = m.id)`).all() as any[]
console.log({ total, done, withoutExtracts: noExtract.length })
for (const r of noExtract.slice(0, 8)) console.log(' -', r.started_at, r.title ?? '—')
db.close()
