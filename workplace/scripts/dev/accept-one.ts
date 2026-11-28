import { openDb } from '../src/db.ts'
import { acceptExtract } from '../src/extractor.ts'

const db = openDb(process.env.WORKPLACE_DB ?? 'workplace.db')
const row = db.prepare("SELECT id, kind FROM extract WHERE status = 'proposed' AND kind = 'task' LIMIT 1").get() as
  | { id: string; kind: string }
  | undefined
if (!row) {
  console.log('нет предложенных задач')
  process.exit(0)
}
console.log('accept:', row.id, acceptExtract(db, row.id))
console.log('tasks:', db.prepare('SELECT title, project_id FROM task').all())
db.close()
