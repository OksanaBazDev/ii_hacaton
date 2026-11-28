import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { findPerson, nameSimilarity } from '../../src/core/person-search.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `person-search-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
db.pragma('foreign_keys = OFF')
db.prepare('INSERT INTO person(id, name, email, post) VALUES (?, ?, ?, ?)').run('bazarova-oxana', 'Bazarova Oxana', 'oxana@example.com', 'Lead')
db.prepare('INSERT INTO person(id, name, email, post) VALUES (?, ?, ?, ?)').run('ivanov-ivan', 'Ivanov Ivan', null, null)

test('имя с опечаткой и в другом порядке находится', () => {
  const variants = ['Оксана Базарова', 'Оксан Базаров', 'Бозарова Оксана', 'Oksana Bazarova', 'Оксана Базароа', 'Базарова']
  for (const query of variants) {
    const match = findPerson(db, query)
    assert.ok(match, `не найдено: ${query}`)
    assert.equal(match?.person.id, 'bazarova-oxana', query)
    assert.ok((match?.score ?? 0) >= 0.6, `${query}: score ${match?.score}`)
  }
})

test('чужая фамилия не путается', () => {
  assert.ok(nameSimilarity('Петров', 'Bazarova Oxana') < 0.5)
  assert.equal(findPerson(db, 'Петров Сидорович'), null)
})

test('точное имя даёт высокую оценку', () => {
  assert.ok(nameSimilarity('Bazarova Oxana', 'Bazarova Oxana') > 0.99)
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
