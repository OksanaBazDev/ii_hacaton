// FILE: workplace/tests/unit/agent-policy.test.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Юнит-тесты политики агента: чувствительность писем, allowlist и подтверждения инструментов.
//   SCOPE: classifySensitive, isToolAllowed, requiresApproval, метаданные SENSITIVE_RULES.
//   DEPENDS: workplace/src/agent/policy.ts
//   LINKS: workplace/docs/verification-plan.xml
// END_MODULE_CONTRACT
// ROLE: TEST
// MAP_MODE: LOCALS
//
// Реальный LLM не вызывается: policy.ts — чистые функции без сети.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SENSITIVE_RULES,
  classifySensitive,
  isToolAllowed,
  requiresApproval,
} from '../../src/agent/policy.ts'

test('письмо со скидкой 20% — чувствительно, категория «деньги»', () => {
  const verdict = classifySensitive({
    subject: 'Скидка 20% на продление',
    body: 'Коллеги, готовы дать скидку 20%, если продлим до конца недели.',
    fromRole: 'client',
    fromName: 'Ольга',
  })

  assert.equal(verdict.sensitive, true)
  assert.ok(verdict.ruleId?.startsWith('money'), `ruleId=${verdict.ruleId}`)
})

test('письмо про оффер кандидату — чувствительно, категория «кадры»', () => {
  const verdict = classifySensitive({
    subject: 'Оффер кандидату',
    body: 'Подготовил оффер кандидату на позицию аналитика, жду комментариев.',
    fromRole: 'team',
    fromName: 'Пётр',
  })

  assert.equal(verdict.sensitive, true)
  assert.ok(verdict.ruleId?.startsWith('hr'), `ruleId=${verdict.ruleId}`)
})

test('«подтвердите срок до 25 декабря» — чувствительно, обязательства клиентам', () => {
  const verdict = classifySensitive({
    subject: 'Сроки поставки',
    body: 'Подтвердите срок до 25 декабря, иначе сорвём запуск.',
    fromRole: 'client',
    fromName: 'Мария',
  })

  assert.equal(verdict.sensitive, true)
  assert.ok(verdict.ruleId?.startsWith('obligations'), `ruleId=${verdict.ruleId}`)
})

test('рассылка «новости продуктов» — не чувствительна', () => {
  const verdict = classifySensitive({
    subject: 'Новости продуктов',
    body: 'В этом выпуске: новые возможности поиска и обновления интерфейса.',
    fromRole: 'team',
    fromName: 'Рассылка',
  })

  assert.equal(verdict.sensitive, false)
  assert.equal(verdict.ruleId, undefined)
})

test('отправитель из руководства делает письмо чувствительным', () => {
  const verdict = classifySensitive({
    subject: 'Созвон',
    body: 'Коротко: созвон переносим на завтра.',
    fromRole: 'коммерческий директор',
    fromName: 'Сергей',
  })

  assert.equal(verdict.sensitive, true)
  assert.equal(verdict.ruleId, 'leadership.sender')
})

test('упоминание коммерческого директора в тексте — чувствительно', () => {
  const verdict = classifySensitive({
    subject: 'Согласование',
    body: 'Коммерческий директор просил ускорить согласование.',
    fromRole: 'team',
    fromName: 'Ирина',
  })

  assert.equal(verdict.sensitive, true)
  assert.equal(verdict.ruleId, 'leadership.title')
})

test('пустое письмо — предохранитель срабатывает консервативно', () => {
  const verdict = classifySensitive({ subject: '', body: '' })

  assert.equal(verdict.sensitive, true)
  assert.equal(verdict.ruleId, 'unknown.empty')
})

test('isToolAllowed: send_email не входит в allowList [get_emails]', () => {
  assert.equal(isToolAllowed('send_email', ['get_emails']), false)
})

test('isToolAllowed: пустой allowList и маска не дают разрешения', () => {
  assert.equal(isToolAllowed('get_emails', []), false)
  assert.equal(isToolAllowed('get_emails', ['*']), false)
  assert.equal(isToolAllowed('get_emails', ['get_emails']), true)
})

test('requiresApproval: send_email из approveList требует подтверждения', () => {
  assert.equal(requiresApproval('send_email', ['send_email']), true)
  assert.equal(requiresApproval('get_emails', ['send_email']), false)
})

test('SENSITIVE_RULES: уникальные id, регулярки без /g и с reason', () => {
  const ids = new Set<string>()
  for (const rule of SENSITIVE_RULES) {
    assert.equal(ids.has(rule.id), false, `дубль id: ${rule.id}`)
    ids.add(rule.id)
    assert.equal(rule.pattern.global, false, `/${rule.id}/ не должен быть с флагом g`)
    assert.ok(rule.reason.length > 0, `пустой reason у ${rule.id}`)
  }
})
