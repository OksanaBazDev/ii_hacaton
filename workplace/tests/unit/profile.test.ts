// FILE: workplace/tests/unit/profile.test.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Юнит-тесты профиля руководителя: загрузка фикстуры, значения по умолчанию, ошибки валидации и текст промпта.
//   SCOPE: loadProfileFromYaml, loadProfileFile, profileToPrompt, простой YAML-парсер.
//   DEPENDS: workplace/src/core/profile.ts, node:test, node:assert/strict
//   LINKS: workplace/tests/fixtures/leader-profile.yaml
// END_MODULE_CONTRACT
// ROLE: TEST
// MAP_MODE: LOCALS
//
// Сеть и БД не используются: только файлы и чистые функции.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import {
  ProfileConfigError,
  loadProfileFile,
  loadProfileFromYaml,
  profileToPrompt,
} from '../../src/core/profile.ts'

const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/leader-profile.yaml', import.meta.url))

/** Минимальный валидный профиль; overrides дописываются ключами верхнего уровня. */
function minimalYaml(overrides: string[] = []): string {
  return [
    'name: Тестовый руководитель',
    'goals:',
    '  - Проверить профиль',
    'neverWithoutApproval:',
    '  - Деньги',
    'autoAllowed:',
    '  - Внутренние встречи',
    'channels:',
    '  approvals: cli',
    '  reports: cli',
    ...overrides,
  ].join('\n')
}

test('фикстура: 3 цели, 4 запрета, каналы telegram', () => {
  const profile = loadProfileFile(FIXTURE_PATH)

  assert.equal(profile.name, 'Ирина Соколова')
  assert.equal(profile.role, 'Операционный директор')
  assert.equal(profile.goals.length, 3)
  assert.equal(profile.neverWithoutApproval.length, 4)
  assert.equal(profile.autoAllowed.length, 2)
  assert.equal(profile.channels.approvals, 'telegram')
  assert.equal(profile.channels.reports, 'telegram')
  assert.ok(profile.style?.includes('Коротко'), `style=${profile.style}`)
})

test('timezone по умолчанию — Europe/Moscow, если ключа нет', () => {
  const profile = loadProfileFromYaml(minimalYaml())

  assert.equal(profile.timezone, 'Europe/Moscow')
})

test('timezone из YAML переопределяет значение по умолчанию', () => {
  const profile = loadProfileFromYaml(minimalYaml(['timezone: Asia/Yekaterinburg']))

  assert.equal(profile.timezone, 'Asia/Yekaterinburg')
})

test('пустые goals — ошибка с путём goals', () => {
  const yaml = [
    'name: Без целей',
    'goals: []',
    'neverWithoutApproval: []',
    'autoAllowed: []',
    'channels:',
    '  approvals: telegram',
    '  reports: telegram',
  ].join('\n')

  assert.throws(
    () => loadProfileFromYaml(yaml),
    (error: unknown) => {
      assert.ok(error instanceof ProfileConfigError, `тип ошибки: ${String(error)}`)
      assert.match(error.message, /goals/)
      return true
    },
  )
})

test('goals без элементов — ошибка с путём goals', () => {
  const yaml = minimalYaml().replace('goals:\n  - Проверить профиль', 'goals:')

  assert.throws(() => loadProfileFromYaml(yaml), /goals/)
})

test('неизвестный канал — ошибка с путём channels.approvals', () => {
  const yaml = minimalYaml().replace('approvals: cli', 'approvals: sms')

  assert.throws(() => loadProfileFromYaml(yaml), /channels\.approvals/)
})

test('YAML-парсер: комментарии, пустые строки, кавычки, вложенность', () => {
  const yaml = [
    '# профиль',
    '',
    'name: "Пётр Смирнов"   # inline-комментарий',
    "role: 'Технический директор'",
    'goals:',
    '  - Первая цель',
    '  - "Вторая # цель"',
    'neverWithoutApproval: []',
    'autoAllowed:',
    '  -  Перенос встреч',
    'channels:',
    '  approvals: email # подтверждения',
    '  reports: cli',
    'style: Сухо и по делу',
    '',
  ].join('\n')

  const profile = loadProfileFromYaml(yaml)

  assert.equal(profile.name, 'Пётр Смирнов')
  assert.equal(profile.role, 'Технический директор')
  assert.deepEqual(profile.goals, ['Первая цель', 'Вторая # цель'])
  assert.deepEqual(profile.neverWithoutApproval, [])
  assert.equal(profile.channels.approvals, 'email')
  assert.equal(profile.channels.reports, 'cli')
  assert.equal(profile.style, 'Сухо и по делу')
  assert.equal(profile.timezone, 'Europe/Moscow')
})

test('profileToPrompt: все цели и запрет без подтверждения', () => {
  const profile = loadProfileFile(FIXTURE_PATH)
  const prompt = profileToPrompt(profile)

  for (const goal of profile.goals) {
    assert.ok(prompt.includes(goal), `в промпте нет цели: ${goal}`)
  }
  assert.ok(prompt.includes('нельзя без подтверждения'), 'нет блока «нельзя без подтверждения»')
  for (const rule of profile.neverWithoutApproval) {
    assert.ok(prompt.includes(rule), `в промпте нет запрета: ${rule}`)
  }
  for (const rule of profile.autoAllowed) {
    assert.ok(prompt.includes(rule), `в промпте нет автономного действия: ${rule}`)
  }
  assert.ok(prompt.includes(`Стиль: ${profile.style}`), 'в промпте нет стиля')
  assert.ok(prompt.includes('Часовой пояс: Europe/Moscow'), 'в промпте нет часового пояса')
})

test('loadProfileFile: отсутствующий файл — понятная ошибка с путём', () => {
  const missingPath = fileURLToPath(new URL('../fixtures/no-such-profile.yaml', import.meta.url))

  assert.throws(() => loadProfileFile(missingPath), /Не удалось прочитать файл профиля/)
})
