import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n
console.log({
  meetings: one('SELECT COUNT(*) AS n FROM meeting'),
  segments: one('SELECT COUNT(*) AS n FROM segment'),
  vectors: one('SELECT COUNT(*) AS n FROM segment_vec'),
  extracts: one('SELECT COUNT(*) AS n FROM extract'),
})
db.close()
