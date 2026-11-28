// Фиксация живого прогона: событие из протокола создано и удалено.
import { openDb } from '../src/db.ts'
import { emit } from '../src/core/telemetry.ts'

const db = openDb('workplace.db')
db.exec(`CREATE TABLE IF NOT EXISTS protocol_event (
  id TEXT PRIMARY KEY, protocol_id TEXT NOT NULL, ews_id TEXT, subject TEXT NOT NULL,
  start_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'created', created_at TEXT NOT NULL)`)

const protocol = db.prepare("SELECT id FROM protocol WHERE meeting_id = '73cfcc2c-4e9a-4338-ab76-f526b9d88419'").get() as { id: string }
const start = '2026-12-03T15:00'
const ewsId = 'AAMkAGFlMmRjZTc1LTUxOTUtNDRkNS04YzNiLWJjYjE5YmU4NjJjNQBGAAAAAACw8cpkWw8BTZbKV/PVHiVWBwB07/6cVcfTRb7uCPIU9En1AAAAAAENAAB07/6cVcfTRb7uCPIU9En1AAF45x5AAAA='
db.prepare(
  `INSERT OR REPLACE INTO protocol_event(id, protocol_id, ews_id, subject, start_at, status, created_at)
   VALUES (?, ?, ?, ?, ?, 'deleted', ?)`,
).run(`${protocol.id}:${start}`, protocol.id, ewsId, 'Еженедельный синк с Казной', start, new Date().toISOString())
emit(db, { type: 'protocol.event_created', entityType: 'protocol', entityId: protocol.id, actor: 'agent', payload: { title: 'Еженедельный синк с Казной', start, id: ewsId, deleted: true } })
console.log('зафиксировано: событие создано из протокола и удалено')
db.close()
