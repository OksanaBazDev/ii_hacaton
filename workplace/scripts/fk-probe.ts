import { openDb } from '../src/db.ts'
import { join } from 'node:path'
import { mkdirSync, rmSync } from 'node:fs'

mkdirSync('.tmp', { recursive: true })
const path = join('.tmp', 'fk-probe.db')
rmSync(path, { force: true })
const db = openDb(path)
console.log('task fks:', JSON.stringify(db.prepare('PRAGMA foreign_key_list(task)').all()))
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('alfa', 'Альфа')").run()
console.log('tenant rows:', JSON.stringify(db.prepare('SELECT id FROM tenant').all()))
try {
  db.prepare(
    `INSERT INTO task(id, tenant_id, title, status, priority, created_at, updated_at)
     VALUES ('t1', 'alfa', 'Проверка', 'open', 'normal', '2026-01-01', '2026-01-01')`,
  ).run()
  console.log('task inserted ok')
} catch (e) {
  console.log('task insert failed:', (e as Error).message)
}
db.close()
