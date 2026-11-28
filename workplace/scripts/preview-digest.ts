// Предпросмотр дайджеста без отправки.
import { openDb } from '../src/db.ts'
import { buildDigestForTenant } from '../src/api/telegram.ts'

const db = openDb('workplace.db')
const tenant = process.argv[2] ?? 'develonica'
const date = process.argv[3] ?? new Date().toISOString().slice(0, 10)

const { message, plan } = buildDigestForTenant(db, tenant, date)
console.log(message.text)
console.log('\nблоков:', plan.blocks.length, 'решений:', message.keyboard.length)
db.close()
