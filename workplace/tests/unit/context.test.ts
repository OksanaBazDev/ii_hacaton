import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildCql, findContextPages, renderContext } from '../../src/agent/context.ts'

test('CQL собирается из темы и экранирует кавычки', () => {
  const cql = buildCql('Подготовить "КП" для клиента')
  assert.match(cql, /^type=page and text ~ "/)
  assert.doesNotMatch(cql, /"КП"/)
})

test('контекст берёт не больше лимита страниц', async () => {
  const fake = { search: async () => ({ pages: [{ id: '1', title: 'A' }, { id: '2', title: 'B' }, { id: '3', title: 'C' }, { id: '4', title: 'D' }] }) }
  const pages = await findContextPages(fake, 'КП', 3)
  assert.equal(pages.length, 3)
})

test('пустой результат даёт пустой контекст', async () => {
  const fake = { search: async () => ({ pages: [] }) }
  assert.equal(renderContext(await findContextPages(fake, 'x')), '')
})

test('контекст содержит заголовки и id', () => {
  const text = renderContext([{ id: '42', title: 'Регламент КП' }])
  assert.match(text, /Регламент КП/)
  assert.match(text, /42/)
})
