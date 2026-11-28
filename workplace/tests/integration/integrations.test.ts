import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { getIntegration, listIntegrations, resolveConfluenceSpace, seedIntegrations, setIntegration } from '../../src/core/integrations.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `integrations-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('develonica','Девелоника'), ('alfa','Альфа')").run()

test('привязка создаётся и читается', () => {
  setIntegration(db, { tenantId: 'develonica', kind: 'confluence', system: 'develonica', baseUrl: 'https://conf.develonica.group', target: 'DTCQ' })
  const item = getIntegration(db, 'develonica', 'confluence')
  assert.equal(item?.target, 'DTCQ')
  assert.equal(item?.baseUrl, 'https://conf.develonica.group')
})

test('пространство Confluence берётся из привязки тенанта', () => {
  assert.equal(resolveConfluenceSpace(db, 'develonica'), 'DTCQ')
  assert.equal(resolveConfluenceSpace(db, 'alfa'), null)
})

test('у разных тенантов разные системы', () => {
  setIntegration(db, { tenantId: 'alfa', kind: 'jira', system: 'alfa', baseUrl: 'https://jira.moscow.alfaintra.net', target: 'AUTOTESTS' })
  const dev = listIntegrations(db, 'develonica')
  const alfa = listIntegrations(db, 'alfa')
  assert.equal(dev.length, 1)
  assert.equal(alfa[0].baseUrl, 'https://jira.moscow.alfaintra.net')
})

test('повторная привязка обновляет, а не дублирует', () => {
  setIntegration(db, { tenantId: 'develonica', kind: 'confluence', system: 'develonica', baseUrl: 'https://conf.develonica.group', target: 'SDC' })
  assert.equal(listIntegrations(db, 'develonica').length, 1)
  assert.equal(resolveConfluenceSpace(db, 'develonica'), 'SDC')
})

test('seed заполняет тенантов', () => {
  seedIntegrations(db)
  const all = listIntegrations(db)
  assert.ok(all.some((i) => i.tenantId === 'develonica' && i.kind === 'calendar'))
  assert.equal(resolveConfluenceSpace(db, 'develonica'), 'DTCQ')
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
