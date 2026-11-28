import { openDb } from '../src/db.ts'
import { setSetting } from '../src/api/telegram.ts'

const db = openDb('workplace.db')
setSetting(db, 'telegram_offset', '0')
console.log('offset сброшен')
db.close()
