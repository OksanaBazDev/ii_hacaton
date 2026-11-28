import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const all = (sql: string) => db.prepare(sql).all()
console.log('по платформам:', all('SELECT platform, COUNT(*) AS n FROM meeting GROUP BY platform'))
console.log('\nплатформа × заголовок:')
for (const r of all(`SELECT platform, title, COUNT(*) AS n FROM meeting
  GROUP BY platform, title ORDER BY n DESC LIMIT 30`) as any[]) {
  console.log(`${String(r.n).padStart(3)}  ${String(r.platform).padEnd(6)} ${r.title ?? '—'}`)
}
db.close()
