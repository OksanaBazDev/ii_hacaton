import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const r = db.prepare("DELETE FROM person_identity WHERE kind = 'phone' AND value = '+79270000000'").run()
console.log('removed test phone:', r.changes)
db.close()
