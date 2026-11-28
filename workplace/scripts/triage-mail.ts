// Прогон триажа по реальным письмам.
import { openDb } from '../src/db.ts'
import { triageSignals } from '../src/agent/tasks/triage.ts'

const db = openDb('workplace.db')
const tenant = process.argv[2] ?? 'develonica'
const limit = Number(process.argv[3] ?? 20)

const t0 = Date.now()
const res = await triageSignals(db, { tenantId: tenant, limit, batchSize: 10 })
console.log('время:', Date.now() - t0, 'мс')
console.log('писем:', res.signals, 'решений:', res.decisions.length, 'предохранитель:', res.guardOverrides, 'батчей:', res.batches)
console.log('токены:', res.usage)

for (const d of res.decisions.slice(0, 10)) {
  console.log(`${d.action.padEnd(22)} ${d.source.padEnd(6)} ${d.reason.slice(0, 90)}`)
}
db.close()
