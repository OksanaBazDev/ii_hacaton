// FILE: workplace/src/reattribute.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Пересчитывает тенант и проект у всех встреч по правилам атрибуции.
//   SCOPE: обход встреч, применение правил, отчёт по источникам и тенантам.
//   DEPENDS: src/db.ts, src/attribution.ts
//   LINKS: workplace-model.md §10
// END_MODULE_CONTRACT

import { openDb } from './db.ts'
import { applyAttribution } from './attribution.ts'

const db = openDb(process.argv.includes('--db') ? process.argv[process.argv.indexOf('--db') + 1] : 'workplace.db')
const rows = db.prepare('SELECT id FROM meeting').all() as { id: string }[]

const bySource: Record<string, number> = {}
for (const r of rows) {
  const a = applyAttribution(db, r.id)
  bySource[a.source] = (bySource[a.source] ?? 0) + 1
}

console.log('встреч:', rows.length, 'источники:', bySource)
const byTenant = db.prepare(
  `SELECT COALESCE(tenant_id, '—') AS tenant, COUNT(*) AS n FROM meeting GROUP BY tenant_id ORDER BY n DESC`,
).all()
console.log('по тенантам:', byTenant)
const byPlatform = db.prepare(
  `SELECT platform, COALESCE(tenant_id, '—') AS tenant, COUNT(*) AS n FROM meeting GROUP BY platform, tenant_id ORDER BY platform`,
).all()
console.log('платформа × тенант:', byPlatform)
db.close()
