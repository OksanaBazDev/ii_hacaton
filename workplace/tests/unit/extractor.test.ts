// Проверка, что node --test подхватывает TS через type stripping.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classify, normalize } from '../../src/extractor.ts'

test('normalize убирает пунктуацию и приводит к нижнему регистру', () => {
  assert.equal(normalize('Привет, МИР!'), 'привет мир')
})

test('classify находит задачу по маркеру «надо»', () => {
  const r = classify('Надо подготовить отчёт к пятнице, иначе будет плохо')
  assert.equal(r?.kind, 'task')
})

test('classify не берёт короткие реплики', () => {
  assert.equal(classify('Угу'), null)
})
