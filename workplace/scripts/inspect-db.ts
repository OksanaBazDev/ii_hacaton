import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
for (const t of ['meeting', 'segment', 'task', 'extract']) {
  const cols = db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]
  console.log(t, ':', cols.map((c) => c.name).join(', '))
}
console.log('meetings:', db.prepare('SELECT COUNT(1) AS n FROM meeting').get())
console.log('segments:', db.prepare('SELECT COUNT(1) AS n FROM segment').get())
const sample = db.prepare('SELECT id, title, tenant_id FROM meeting ORDER BY rowid DESC LIMIT 3').all()
console.log(sample)
db.close()
