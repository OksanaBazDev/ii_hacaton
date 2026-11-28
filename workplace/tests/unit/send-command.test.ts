import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseSendCommand } from '../../src/api/telegram.ts'

test('команда /send разбирается на адрес, тему и тело', () => {
  const parsed = parseSendCommand('/send olga@example.com | КП для клиента | Добрый день, во вложении КП.')
  assert.deepEqual(parsed, { to: 'olga@example.com', subject: 'КП для клиента', body: 'Добрый день, во вложении КП.' })
})

test('тело может содержать вертикальную черту', () => {
  const parsed = parseSendCommand('/send a@b.c | тема | строка 1 | строка 2')
  assert.equal(parsed?.body, 'строка 1 | строка 2')
})

test('неверный формат возвращает null', () => {
  assert.equal(parseSendCommand('/send без формата'), null)
  assert.equal(parseSendCommand('/send not-an-email | тема | тело'), null)
})
