// FILE: workplace/tests/unit/digest-state.test.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Юнит-тесты чистого состояния дайджеста: разбор state/choices и рендер текста с клавиатурой.
//   SCOPE: parseDigestState, parseDigestChoices, renderDigestState (approve/reject/change/approveall, «всё обработано»).
//   DEPENDS: workplace/src/agent/tasks/digest-state.ts
//   LINKS: workplace/src/api/telegram.ts (handleUpdate), tests/unit/digest.test.ts
//   ROLE: TEST
//   MAP_MODE: LOCALS
// END_MODULE_CONTRACT
//
// Сеть и БД не трогаются: digest-state.ts — чистые функции.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseDigestChoices,
  parseDigestState,
  renderDigestState,
  type DigestState,
} from '../../src/agent/tasks/digest-state.ts'

function baseState(): DigestState {
  return {
    tenantId: 'work',
    chatId: '216437112',
    baseText: [
      '**План на 2026-12-07**',
      '',
      '**Ждут только руководителя:**',
      '1) [спросить_руководителя] Согласовать скидку — деньги',
      '',
      '**Можно делегировать:**',
      '2) [делегировать] Доступ к CRM — продажи',
      '',
      '**Остальное:**',
      '3) [в_сводку] Отчёт за ноябрь — статус',
    ].join('\n'),
    items: [
      { id: 'triage:a', subject: 'Согласовать скидку', action: 'спросить_руководителя' },
      { id: 'triage:b', subject: 'Доступ к CRM', action: 'делегировать' },
      { id: 'triage:c', subject: 'Отчёт за ноябрь', action: 'в_сводку' },
    ],
  }
}

test('без ответов: текст не меняется, пары кнопок и «Утвердить всё»', () => {
  const state = baseState()
  const rendered = renderDigestState(state, {}, 42)

  assert.equal(rendered.text, state.baseText)
  assert.equal(rendered.keyboard.length, 4)
  assert.deepEqual(rendered.keyboard[0], [
    { text: '✅ 1', callback_data: 'approve:triage:a' },
    { text: '❌ 1', callback_data: 'reject:triage:a' },
  ])
  assert.deepEqual(rendered.keyboard[3], [
    { text: '✅ Утвердить всё', callback_data: 'approveall:42' },
  ])
})

test('без messageId кнопки «Утвердить всё» нет', () => {
  const rendered = renderDigestState(baseState(), {})
  assert.equal(rendered.keyboard.length, 3)
  assert.equal(JSON.stringify(rendered.keyboard).includes('approveall'), false)
})

test('частичный ответ: ✅ в строке решения, «Изменить» вместо пары, approveall остаётся', () => {
  const rendered = renderDigestState(baseState(), { 'triage:b': true }, 42)

  assert.equal(
    rendered.text.includes('2) ✅ [делегировать] Доступ к CRM — продажи'),
    true,
    rendered.text,
  )
  assert.equal(rendered.text.includes('1) ✅'), false)
  assert.equal(rendered.text.endsWith('Все решения приняты. Если ошиблись — нажмите «Изменить».'), false)
  assert.deepEqual(rendered.keyboard[1], [
    { text: '↩️ Изменить 2', callback_data: 'change:triage:b' },
  ])
  assert.equal(rendered.keyboard.length, 4)
  assert.equal(rendered.keyboard.at(-1)?.[0]?.callback_data, 'approveall:42')
})

test('все обработаны: финальная строка, только «Изменить N», approveall убран', () => {
  const rendered = renderDigestState(baseState(), { 'triage:a': true, 'triage:b': false, 'triage:c': true }, 42)

  assert.equal(rendered.text.includes('1) ✅ [спросить_руководителя]'), true)
  assert.equal(rendered.text.includes('2) ❌ [делегировать]'), true)
  assert.equal(rendered.text.includes('3) ✅ [в_сводку]'), true)
  assert.equal(rendered.text.endsWith('\n\nВсе решения приняты. Если ошиблись — нажмите «Изменить».'), true)
  assert.equal(rendered.keyboard.length, 3)
  assert.deepEqual(rendered.keyboard, [
    [{ text: '↩️ Изменить 1', callback_data: 'change:triage:a' }],
    [{ text: '↩️ Изменить 2', callback_data: 'change:triage:b' }],
    [{ text: '↩️ Изменить 3', callback_data: 'change:triage:c' }],
  ])
  assert.equal(JSON.stringify(rendered.keyboard).includes('approveall'), false)
})

test('повторный рендер не дублирует знак ✅/❌', () => {
  const state = baseState()
  state.baseText = state.baseText.replace('1) ', '1) ✅ ')
  const rendered = renderDigestState(state, { 'triage:a': true })

  assert.equal(rendered.text.includes('1) ✅ ✅'), false)
  assert.equal(rendered.text.includes('1) ✅ [спросить_руководителя]'), true)
})

test('пустые items: текст не меняется, клавиатура пустая', () => {
  const state: DigestState = { tenantId: 'work', chatId: '1', baseText: '**План на 2026-12-07**', items: [] }
  const rendered = renderDigestState(state, {}, 42)

  assert.equal(rendered.text, '**План на 2026-12-07**')
  assert.deepEqual(rendered.keyboard, [])
})

test('parseDigestState: валидный JSON, битый JSON, нет items, пустые id', () => {
  const valid = parseDigestState(JSON.stringify(baseState()))
  assert.equal(valid?.items.length, 3)
  assert.equal(valid?.tenantId, 'work')

  assert.equal(parseDigestState('{не json'), null)
  assert.equal(parseDigestState(''), null)
  assert.equal(parseDigestState(null), null)
  assert.equal(parseDigestState(JSON.stringify({ tenantId: 'work' })), null)

  const filtered = parseDigestState(JSON.stringify({
    tenantId: 'work',
    chatId: '1',
    baseText: 'x',
    items: [{ id: 'triage:a' }, { id: '   ' }, { id: 5 }, null],
  }))
  assert.equal(filtered?.items.length, 1)
  assert.equal(filtered?.items[0].id, 'triage:a')
})

test('parseDigestChoices: только boolean, мусор даёт {}', () => {
  assert.deepEqual(parseDigestChoices('{"triage:a":true,"triage:b":false,"triage:c":"да"}'), {
    'triage:a': true,
    'triage:b': false,
  })
  assert.deepEqual(parseDigestChoices('{битый'), {})
  assert.deepEqual(parseDigestChoices(''), {})
  assert.deepEqual(parseDigestChoices('null'), {})
})
