import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const rows = db.prepare("SELECT id FROM task WHERE title LIKE '[e2e]%' AND status != 'cancelled'").all() as { id: string }[]
for (const row of rows) {
  db.prepare("UPDATE task SET status = 'cancelled', updated_at = ?, closed_at = ? WHERE id = ?")
    .run(new Date().toISOString(), new Date().toISOString(), row.id)
}
console.log('отменено e2e-задач:', rows.length)
db.close()
