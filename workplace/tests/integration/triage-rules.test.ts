import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import {
  DEFAULT_TRIAGE_RULES,
  loadTriageRules,
  matchTriageRule,
  saveTriageRules,
} from '../../src/core/triage-rules.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `triage-rules-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)

test('по умолчанию правила про деньги, кадры и обязательства', () => {
  const rules = loadTriageRules(db)
  assert.equal(rules.length, DEFAULT_TRIAGE_RULES.length)
  assert.ok(rules.some((r) => r.id === 'money'))
})

test('совпадение по слову, регистру и ё', () => {
  const rules = loadTriageRules(db)
  assert.equal(matchTriageRule('Счёт на оплату', rules)?.id, 'money')
  assert.equal(matchTriageRule('ОФФЕР кандидату', rules)?.id, 'hr')
  assert.equal(matchTriageRule('просто созвон', rules), null)
})

test('выключенное правило не срабатывает', () => {
  const rules = saveTriageRules(db, [{ ...DEFAULT_TRIAGE_RULES[0], enabled: false }])
  assert.equal(matchTriageRule('скидка 10%', rules), null)
})

test('сохранение и загрузка правил', () => {
  saveTriageRules(db, [{
    id: 'spam', title: 'Рассылки', keywords: ['рассылк'], action: 'игнорировать', enabled: true, reason: 'шум',
  }])
  const rules = loadTriageRules(db)
  assert.equal(rules.length, 1)
  assert.equal(matchTriageRule('Массовая рассылка', rules)?.action, 'игнорировать')
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
