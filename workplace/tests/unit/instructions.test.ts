import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { addInstruction, buildInstructionsHint, deleteInstruction, listInstructions } from '../../src/agent/learning.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `instructions-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
db.pragma('foreign_keys = OFF')

test('указание запоминается и попадает в подсказку промпта', () => {
  const id = addInstruction(db, 'develonica', 'Задачи на Васю не назначать — он уволился, теперь Света', 'telegram')
  const list = listInstructions(db, 'develonica')
  assert.equal(list.length, 1)
  assert.match(list[0].text, /Света/)
  const hint = buildInstructionsHint(db, 'develonica')
  assert.match(hint, /Постоянные указания руководителя/)
  assert.match(hint, /теперь Света/)
  deleteInstruction(db, 'develonica', id)
  assert.equal(listInstructions(db, 'develonica').length, 0)
})

test('одинаковые указания не дублируются', () => {
  addInstruction(db, 'develonica', 'Пятницу после 16:00 не занимать', 'admin')
  addInstruction(db, 'develonica', 'Пятницу после 16:00 не занимать', 'telegram')
  assert.equal(listInstructions(db, 'develonica').length, 1)
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
