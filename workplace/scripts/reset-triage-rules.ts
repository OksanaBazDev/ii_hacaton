import { openDb } from '../src/db.ts'
const db = openDb('workplace.db')
db.prepare("DELETE FROM app_setting WHERE key = 'triage:rules'").run()
console.log('правила сброшены к значениям по умолчанию')
db.close()
