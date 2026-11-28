import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const row = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'segment_vec'").get() as { sql: string }
const meta = db.prepare("SELECT value FROM meta WHERE key = 'embedder'").get() as { value: string } | undefined
const n = db.prepare('SELECT COUNT(*) AS n FROM segment_vec').get() as { n: number }
console.log('table:', row.sql.replace(/\s+/g, ' '))
console.log('embedder:', meta?.value, 'vectors:', n.n)
db.close()
