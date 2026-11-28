// FILE: workplace/tests/unit/digest.test.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Юнит-тесты сборки утреннего дайджеста и разбора callback-кнопок.
//   SCOPE: buildDigest (текст, клавиатура, лимит решений, лимит 3900, экранирование «<»/«>»), parseCallback.
//   DEPENDS: workplace/src/agent/tasks/digest.ts
//   LINKS: workplace/docs/implementation-plan.md (T2, GATE 2)
// END_MODULE_CONTRACT
// ROLE: TEST
// MAP_MODE: LOCALS
//
// Сеть и БД не трогаются: digest.ts — чистые функции.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildDigest,
  parseCallback,
  type DigestDecision,
  type DigestInput,
  type DigestPlan,
} from '../../src/agent/tasks/digest.ts'

const TEXT_LIMIT = 3900

function basePlan(): DigestPlan {
  return {
    date: '2026-11-26',
    summary: 'Спокойный день: два блока, два решения ждут ответа.',
    blocks: [
      { start: '09:00', end: '09:30', title: 'Встреча', kind: 'встреча' },
      { start: '11:00', end: '12:00', title: 'Фокус', kind: 'фокус' },
    ],
  }
}

function decision(id: string, overrides: Partial<DigestDecision> = {}): DigestDecision {
  return {
    id,
    action: 'спросить_руководителя',
    subject: `Тема ${id}`,
    reason: 'причина',
    assignee: null,
    ...overrides,
  }
}

/** Номер из текста кнопки «✅ 3» → 3. */
function buttonNumber(text: string): number {
  return Number(text.replace(/\D+/g, ''))
}

test('базовый дайджест: заголовок, блоки, решения и по ряду кнопок на решение', () => {
  const input: DigestInput = {
    plan: basePlan(),
    decisions: [
      { id: 'd-1', action: 'спросить_руководителя', subject: 'Скидка 20%', reason: 'деньги', assignee: null },
      { id: 'd-2', action: 'делегировать', subject: 'Доступ к CRM', reason: 'просит отдел продаж', assignee: 'Пётр' },
    ],
  }

  const message = buildDigest(input)

  assert.equal(
    message.text,
    [
      '**План на 2026-11-26**',
      'Спокойный день: два блока, два решения ждут ответа.',
      '',
      '• 09:00–09:30 Встреча',
      '• 11:00–12:00 Фокус',
      '',
      '**Ждут только руководителя:**',
      '1) [спросить_руководителя] Скидка 20% — деньги',
      '',
      '**Можно делегировать:**',
      '2) [делегировать] Доступ к CRM — просит отдел продаж',
    ].join('\n'),
  )
  assert.equal(message.truncated, 0)
  assert.deepEqual(message.keyboard, [
    [
      { text: '✅ 1', callback_data: 'approve:d-1' },
      { text: '❌ 1', callback_data: 'reject:d-1' },
    ],
    [
      { text: '✅ 2', callback_data: 'approve:d-2' },
      { text: '❌ 2', callback_data: 'reject:d-2' },
    ],
  ])
})

test('решений больше лимита: truncated = остаток, в тексте «…и ещё N»', () => {
  const decisions = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7'].map((id) => decision(id))
  const message = buildDigest({ plan: basePlan(), decisions, maxDecisions: 5 })

  assert.equal(message.truncated, 2)
  assert.equal(message.keyboard.length, 5)
  assert.match(message.text, /…и ещё 2$/)
  assert.equal(message.text.includes('6) ['), false, 'шестое решение не должно попадать в текст')
  assert.deepEqual(message.keyboard[4]?.[0], { text: '✅ 5', callback_data: 'approve:k5' })
})

test('нулевой лимит: решений в тексте нет, все уходят в truncated', () => {
  const message = buildDigest({ plan: basePlan(), decisions: [decision('a'), decision('b')], maxDecisions: 0 })

  assert.equal(message.keyboard.length, 0)
  assert.equal(message.truncated, 2)
  assert.equal(message.text.includes('Ждут решения:'), false)
  assert.match(message.text, /…и ещё 2$/)
})

test('длинный текст обрезается по границе строки и не превышает 3900', () => {
  const longName = 'Д'.repeat(200)
  const decisions = Array.from({ length: 40 }, (_, i) =>
    decision(`long-${i}`, { subject: `${longName} ${i}`, reason: 'О'.repeat(150) }),
  )
  const message = buildDigest({ plan: basePlan(), decisions, maxDecisions: 40 })

  assert.ok(message.text.length <= TEXT_LIMIT, `длина ${message.text.length}`)
  assert.equal(message.text.endsWith('…'), true)
  assert.equal(message.text.includes('План на 2026-11-26'), true)

  // Кнопки только для строк, которые реально остались в тексте.
  const lines = message.text.split('\n')
  assert.ok(message.keyboard.length > 0)
  for (const row of message.keyboard) {
    const number = buttonNumber(row[0]!.text)
    assert.ok(
      lines.some((line) => line.startsWith(`${number}) `)),
      `кнопка ${number} без строки в тексте`,
    )
  }
})

test('одна огромная сводка: текст всё равно укладывается в лимит', () => {
  const plan: DigestPlan = { date: '2026-11-26', summary: 'Я'.repeat(5000), blocks: [] }
  const message = buildDigest({ plan, decisions: [] })

  assert.ok(message.text.length <= TEXT_LIMIT, `длина ${message.text.length}`)
  assert.equal(message.text.endsWith('…'), true)
  assert.equal(message.keyboard.length, 0)
})

test('сырые «<» и «>» заменяются на «‹» и «›»', () => {
  const plan: DigestPlan = {
    date: '2026-11-26',
    summary: 'Скидка <5%> и доход > плана',
    blocks: [{ start: '09:00', end: '09:30', title: 'Разбор <бюджета>', kind: 'встреча' }],
  }
  const message = buildDigest({
    plan,
    decisions: [decision('x', { subject: 'Оффер <кандидату>', reason: 'кадры > норма' })],
  })

  assert.equal(/[<>]/.test(message.text), false, message.text)
  assert.equal(message.text.includes('‹5%›'), true)
  assert.equal(message.text.includes('‹кандидату›'), true)
})

test('блоков больше восьми: в тексте ровно 8 маркеров «•»', () => {
  const blocks = Array.from({ length: 10 }, (_, i) => ({
    start: '09:00',
    end: '09:30',
    title: `Блок ${i + 1}`,
    kind: 'встреча',
  }))
  const message = buildDigest({ plan: { date: '2026-11-26', summary: 'Сводка', blocks }, decisions: [] })

  const bullets = message.text.split('\n').filter((line) => line.startsWith('• '))
  assert.equal(bullets.length, 8)
  assert.equal(message.text.includes('Блок 9'), false)
})

test('без решений и блоков: только заголовок, клавиатура пустая', () => {
  const message = buildDigest({ plan: { date: '2026-11-26', summary: '', blocks: [] }, decisions: [] })

  assert.equal(message.text, '**План на 2026-11-26**')
  assert.deepEqual(message.keyboard, [])
  assert.equal(message.truncated, 0)
})

test('решение без id не попадает ни в текст, ни в кнопки', () => {
  const message = buildDigest({
    plan: basePlan(),
    decisions: [decision(''), decision('ok'), decision('   ')],
  })

  assert.equal(message.keyboard.length, 1)
  assert.equal(message.truncated, 0)
  assert.equal(message.text.includes('1) [спросить_руководителя] Тема ok'), true)
})

test('parseCallback: approve, reject, open', () => {
  assert.deepEqual(parseCallback('approve:triage:1'), { kind: 'approve', id: 'triage:1' })
  assert.deepEqual(parseCallback('reject:d-2'), { kind: 'reject', id: 'd-2' })
  assert.deepEqual(parseCallback('open:x'), { kind: 'open', id: 'x' })
})

test('parseCallback: мусор даёт null', () => {
  const garbage = [
    '',
    '   ',
    'approve',
    'approve:',
    'approve:   ',
    ':id',
    'delete:1',
    'APPROVE:1',
    'approve ;1',
    '1',
    'unknown:1',
  ]
  for (const data of garbage) {
    assert.equal(parseCallback(data), null, `ожидался null для ${JSON.stringify(data)}`)
  }
})

test('parseCallback: id с «:» внутри сохраняется целиком, внешние пробелы срезаются', () => {
  assert.deepEqual(parseCallback('  open:a:b:c  '), { kind: 'open', id: 'a:b:c' })
  assert.deepEqual(parseCallback('approve: spaced id '), { kind: 'approve', id: 'spaced id' })
})
