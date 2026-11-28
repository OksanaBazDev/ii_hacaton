import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildChatPrompt } from '../../src/api/telegram.ts'

test('история диалога попадает в промпт', () => {
  const prompt = buildChatPrompt(
    [
      { role: 'user', text: 'по базаровой дай сводку' },
      { role: 'assistant', text: 'Сводка по Базаровой Оксане…' },
    ],
    'о чем говорила на встречах?',
  )
  assert.match(prompt, /Предыдущий диалог/)
  assert.match(prompt, /базаровой/)
  assert.match(prompt, /Текущий вопрос: о чем говорила/)
})

test('без истории промпт равен вопросу', () => {
  assert.equal(buildChatPrompt([], 'привет'), 'привет')
})
