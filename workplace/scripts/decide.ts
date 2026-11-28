// Прогон решения по кнопке без Telegram: та же логика, что в handleUpdate.
import { openDb } from '../src/db.ts'
import { applyDecision, pendingDecisions } from '../src/api/telegram.ts'

const db = openDb('workplace.db')
const tenant = process.argv[2] ?? 'develonica'
const mode = process.argv[3] ?? 'approve'
const id = process.argv[4]

const decisions = pendingDecisions(db, tenant, 20)
if (decisions.length === 0) {
  console.log('нет ожидающих решений')
  process.exit(0)
}

const target = id ? decisions.find((d) => d.id === id) : decisions[0]
if (!target) {
  console.log('решение не найдено')
  process.exit(1)
}

console.log('решение:', target.action, '|', target.subject)
const result = applyDecision(db, target.id, tenant, mode === 'approve')
console.log('результат:', result)

const status = db.prepare('SELECT status FROM triage_decision WHERE id = ?').get(target.id)
console.log('статус в базе:', status)
const tasks = db.prepare('SELECT id, title, status FROM task WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 3').all(tenant)
console.log('последние задачи:', tasks)
db.close()
