import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const r = db.prepare("DELETE FROM task WHERE title = 'Проверить мост задач в Jira'").run()
console.log('removed test task:', r.changes)
console.log(db.prepare('SELECT id, title, status FROM task').all())
db.close()
