import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildTriageInstructions } from '../../src/agent/tasks/triage.ts'
import { loadProfileFromYaml } from '../../src/core/profile.ts'

const profileA = loadProfileFromYaml(`
name: Иван Петров
goals:
  - Выполнить план продаж SMB
  - Запустить партнёрский канал
neverWithoutApproval:
  - деньги и бюджеты
autoAllowed:
  - перенос внутренних встреч
channels:
  approvals: telegram
  reports: telegram
`)

const profileB = loadProfileFromYaml(`
name: Мария Иванова
goals:
  - Сократить время ответа клиентам
neverWithoutApproval:
  - кадры
autoAllowed:
  - отказ от рассылок
channels:
  approvals: telegram
  reports: email
`)

test('промпт триажа содержит цели профиля', () => {
  const prompt = buildTriageInstructions(profileA)
  assert.match(prompt, /план продаж SMB/i)
  assert.match(prompt, /партнёрский канал/i)
  assert.match(prompt, /деньги и бюджеты/i)
})

test('второй профиль даёт другой промпт без правок кода', () => {
  const a = buildTriageInstructions(profileA)
  const b = buildTriageInstructions(profileB)
  assert.notEqual(a, b)
  assert.match(b, /время ответа клиентам/i)
  assert.doesNotMatch(b, /план продаж SMB/i)
})

test('без профиля промпт остаётся базовым', () => {
  const base = buildTriageInstructions()
  assert.doesNotMatch(base, /ПРОФИЛЬ РУКОВОДИТЕЛЯ/)
})
