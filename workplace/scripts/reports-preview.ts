// FILE: workplace/scripts/reports-preview.ts
// PURPOSE: Печатает вечерний и недельный отчёты без отправки в Telegram — проверка демо-данных.
// DEPENDS: src/db.ts, src/core/reports.ts
// LINKS: scripts/scheduler.ts (те же тексты уходят в Telegram)
//
// Запуск внутри контейнера app:  node scripts/reports-preview.ts work
import { openDb } from '../src/db.ts'
import { buildEveningSummary, buildWeeklySummary } from '../src/core/reports.ts'

const tenantId = process.argv[2] ?? 'work'
const db = openDb(process.env.WORKPLACE_DB ?? 'workplace.db')

console.log(await buildEveningSummary(db, tenantId))
console.log('\n---\n')
console.log(await buildWeeklySummary(db, tenantId))
