import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { ingestMailMessages } from '../../src/ingest/mail.ts'
import { pendingSignals, storeSignal } from '../../src/ingest/signals.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `signals-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)

const db = openDb(dbPath)
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('alfa', 'Альфа')").run()

const message = {
  id: 'm001',
  subject: 'Сроки запуска',
  from_name: 'Клиент',
  from_email: 'client@example.com',
  to: ['p01@company.example'],
  received: '2026-12-07T08:38:00+03:00',
  is_read: false,
  body: 'Подтвердите срок до 25 декабря.',
  folder: 'inbox',
}

test('письмо превращается в сигнал и сохраняется один раз', () => {
  const first = ingestMailMessages(db, [message], 'alfa')
  assert.equal(first.stored, 1)
  const second = ingestMailMessages(db, [message], 'alfa')
  assert.equal(second.stored, 0)
  assert.equal(second.duplicates, 1)
})

test('сигнал читается обратно с метаданными', () => {
  const signals = pendingSignals(db, 'alfa', 'mail')
  assert.equal(signals.length, 1)
  assert.equal(signals[0].subject, 'Сроки запуска')
  assert.equal(signals[0].meta?.fromName, 'Клиент')
})

test('дедуп держится на уровне канала и внешнего id', () => {
  const a = storeSignal(db, {
    channel: 'mail', externalId: 'x1', tenantId: 'alfa', author: 'a', subject: 's', body: 'b', receivedAt: null,
  })
  const b = storeSignal(db, {
    channel: 'telegram', externalId: 'x1', tenantId: 'alfa', author: 'a', subject: 's', body: 'b', receivedAt: null,
  })
  assert.equal(a.isNew, true)
  assert.equal(b.isNew, true)
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
