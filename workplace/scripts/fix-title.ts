import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
db.prepare('UPDATE task SET title = ? WHERE id = ?').run('Проверка канбана', 'task:mwxkaqz6au82')
console.log(db.prepare('SELECT title FROM task WHERE id = ?').get('task:mwxkaqz6au82'))
db.close()
