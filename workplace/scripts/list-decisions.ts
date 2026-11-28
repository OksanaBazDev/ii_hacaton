import { openDb } from '../src/db.ts'
import { pendingDecisions } from '../src/api/telegram.ts'

const db = openDb('workplace.db')
for (const d of pendingDecisions(db, 'develonica', 20)) {
  console.log(d.id, '|', d.action, '|', d.subject.slice(0, 60))
}
db.close()
