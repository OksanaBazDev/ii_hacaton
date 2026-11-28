import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { createTenant, getTenant, listTenants, tenantByChat } from '../../src/core/tenants.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `tenants-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)

test('тенант создаётся с чатом и профилем', () => {
  const t = createTenant(db, { id: 'beta', name: 'Второй руководитель', chatId: '555', profilePath: 'profiles/beta.yaml' })
  assert.equal(t.chatId, '555')
  assert.equal(t.profilePath, 'profiles/beta.yaml')
})

test('поиск тенанта по чату', () => {
  createTenant(db, { id: 'alfa', name: 'Альфа', chatId: '777' })
  assert.equal(tenantByChat(db, 777)?.id, 'alfa')
  assert.equal(tenantByChat(db, '555')?.id, 'beta')
  assert.equal(tenantByChat(db, 999), null)
})

test('второй тенант не перетирает первый', () => {
  const all = listTenants(db)
  assert.equal(all.length, 2)
  assert.equal(getTenant(db, 'alfa')?.name, 'Альфа')
  assert.equal(getTenant(db, 'beta')?.name, 'Второй руководитель')
})

test('неизвестный тенант — null', () => {
  assert.equal(getTenant(db, 'nope'), null)
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
