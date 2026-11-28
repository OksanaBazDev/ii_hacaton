import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chunkSegments, mergeProtocols, normalizeForMatch, parseSpokenTime, verifyQuote } from '../../src/agent/tasks/protocol.ts'

const segments = [
  { idx: 0, speaker: 'Иван', text: 'Запуск будет 25 декабря, это точно.' },
  { idx: 1, speaker: 'Ольга', text: 'Хорошо, я подготовлю КП к двадцатому.' },
]

test('verifyQuote находит цитату с точностью до пунктуации', () => {
  assert.equal(verifyQuote(segments, 'запуск будет 25 декабря'), 0)
  assert.equal(verifyQuote(segments, 'Я подготовлю КП'), 1)
})

test('verifyQuote отбрасывает выдуманную цитату и слишком короткую', () => {
  assert.equal(verifyQuote(segments, 'мы решили перенести запуск на март'), null)
  assert.equal(verifyQuote(segments, 'да'), null)
})

test('normalizeForMatch убирает пунктуацию и регистр', () => {
  assert.equal(normalizeForMatch('Запуск — 25 декабря!'), 'запуск 25 декабря')
})

test('chunkSegments режет по лимиту и не теряет сегменты', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ idx: i, speaker: 'S', text: 'x'.repeat(50) }))
  const chunks = chunkSegments(many, 300)
  assert.ok(chunks.length > 1)
  assert.equal(chunks.flat().length, 20)
})

test('mergeProtocols склеивает и убирает дубли решений', () => {
  const merged = mergeProtocols([
    { summary: 'A', decisions: [{ text: 'Запуск 25 декабря', quote: 'q1' }], tasks: [], obligations: [], meetings: [], questions: ['?'] },
    { summary: 'B', decisions: [{ text: 'запуск 25 декабря', quote: 'q2' }], tasks: [{ title: 'КП', quote: 'q3' }], obligations: [], meetings: [], questions: [] },
  ])
  assert.equal(merged.decisions.length, 1)
  assert.equal(merged.tasks.length, 1)
  assert.match(merged.summary, /A/)
  assert.match(merged.summary, /B/)
})

test('время словами: на четырнадцать, в четыре, в пятнадцать тридцать', () => {
  assert.deepEqual(parseSpokenTime('на Таике я перенёс встречу на четырнадцать по Москве'), { hours: 14, minutes: 0 })
  assert.deepEqual(parseSpokenTime('у нас в четыре синг по блокеру'), { hours: 4, minutes: 0 })
  assert.deepEqual(parseSpokenTime('созвон в пятнадцать тридцать'), { hours: 15, minutes: 30 })
  assert.equal(parseSpokenTime('просто текст без времени'), null)
})

