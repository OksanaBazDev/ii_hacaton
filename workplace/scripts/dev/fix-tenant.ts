import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const fixed = db.prepare("UPDATE meeting SET tenant_id = 'alfa' WHERE tenant_id IS NULL").run()
console.log('meetings with null tenant fixed:', fixed.changes)
const row = db.prepare("SELECT id, title, tenant_id, project_id FROM meeting WHERE id LIKE 'b8104e8d%'").get()
console.log(row)
db.close()
