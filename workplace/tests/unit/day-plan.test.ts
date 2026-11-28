// FILE: workplace/tests/unit/day-plan.test.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Юнит-тесты чистой сборки плана дня: встречи, задачи к сроку, свободные слоты, просрочки, фокус.
//   SCOPE: пустой день; 2 встречи + задача; просрочка и закрытые задачи; конфликт защищённого блока
//          со встречей; сдвиг задачи с занятых 09:00; исчерпание 8 попыток; детерминизм и отсутствие мутаций.
//   DEPENDS: node:test, node:assert/strict, src/agent/tasks/day-plan.ts
//   LINKS: docs/implementation-plan.md (M5), src/agent/tasks/day-plan.ts
// ROLE: TEST
// MAP_MODE: LOCALS
// END_MODULE_CONTRACT

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildDayPlan, isProtectedEvent, protectedFromEvents } from '../../src/agent/tasks/day-plan.ts'
import type { DayPlanInput, PlanEvent, PlanTask } from '../../src/agent/tasks/day-plan.ts'

const DATE = '2026-12-07'

// START_BLOCK_TEST_HELPERS
function task(overrides: Partial<PlanTask> & { id: string }): PlanTask {
  return {
    title: `Задача ${overrides.id}`,
    status: 'todo',
    priority: 'normal',
    due: DATE,
    ...overrides,
  }
}

function event(uid: string, start: string, end: string, summary?: string): PlanEvent {
  return {
    uid,
    summary: summary ?? `Встреча ${uid}`,
    start: `${DATE}T${start}:00.000Z`,
    end: `${DATE}T${end}:00.000Z`,
    categories: [],
  }
}

function plan(input: Partial<DayPlanInput> & { date?: string }): ReturnType<typeof buildDayPlan> {
  return buildDayPlan({
    date: input.date ?? DATE,
    tasks: input.tasks ?? [],
    events: input.events ?? [],
    ...(input.protectedBlocks === undefined ? {} : { protectedBlocks: input.protectedBlocks }),
  })
}
// END_BLOCK_TEST_HELPERS

test('пустой день: блоков нет, summary нулевая, date сохранён', () => {
  const result = plan({})

  assert.equal(result.date, DATE)
  assert.deepEqual(result.blocks, [])
  assert.deepEqual(result.overdue, [])
  assert.deepEqual(result.questions, [])
  assert.equal(result.summary, 'встреч 0, задач к сроку 0, просрочено 0, фокус-блоков 0')
})

test('2 встречи + 1 задача на сегодня: три блока, порядок по времени', () => {
  const result = plan({
    tasks: [task({ id: 't1', title: 'Согласовать бюджет' })],
    events: [event('ev-late', '14:00', '14:30', 'Совет директоров'), event('ev-early', '10:00', '11:00', 'Планёрка')],
  })

  assert.deepEqual(
    result.blocks.map((block) => block.start),
    ['2026-12-07T09:00:00.000Z', '2026-12-07T10:00:00.000Z', '2026-12-07T14:00:00.000Z'],
  )
  assert.deepEqual(
    result.blocks.map((block) => block.kind),
    ['задача', 'встреча', 'встреча'],
  )
  assert.deepEqual(
    result.blocks.map((block) => block.sourceId),
    ['t1', 'ev-early', 'ev-late'],
  )
  assert.deepEqual(result.blocks.map((block) => block.end), [
    '2026-12-07T09:30:00.000Z',
    '2026-12-07T11:00:00.000Z',
    '2026-12-07T14:30:00.000Z',
  ])
  assert.equal(result.summary, 'встреч 2, задач к сроку 1, просрочено 0, фокус-блоков 0')
})

test('просроченная задача попадает в overdue и questions; закрытые и будущие — нет', () => {
  const overdueTask = task({ id: 't-od', title: 'Подписать акт', due: '2026-12-05' })
  const result = plan({
    tasks: [
      task({ id: 't-done', title: 'Закрытая', due: '2026-12-05', status: 'done' }),
      task({ id: 't-cancel', title: 'Отменённая', due: '2026-12-05', status: 'CANCELLED' }),
      task({ id: 't-future', title: 'Будущая', due: '2026-12-08' }),
      overdueTask,
    ],
  })

  assert.deepEqual(result.overdue.map((item) => item.id), ['t-od'])
  assert.equal(result.questions.length, 1)
  assert.match(result.questions[0] ?? '', /^Просрочено: Подписать акт \(срок 2026-12-05\)$/)
  assert.deepEqual(result.blocks, [])
  assert.equal(result.summary, 'встреч 0, задач к сроку 0, просрочено 1, фокус-блоков 0')
})

test('защищённый блок пересекается со встречей — не добавлен, есть предупреждение', () => {
  const result = plan({
    events: [event('ev-1', '10:00', '11:00', 'Планёрка')],
    protectedBlocks: [
      { start: `${DATE}T10:30:00.000Z`, end: `${DATE}T11:30:00.000Z`, title: 'Разбор стратегии' },
      { start: `${DATE}T11:00:00.000Z`, end: `${DATE}T11:30:00.000Z`, title: 'Звонок клиенту' },
      { start: `${DATE}T15:00:00.000Z`, end: `${DATE}T16:00:00.000Z`, title: 'Глубокая работа' },
    ],
  })

  const focus = result.blocks.filter((block) => block.kind === 'фокус')
  assert.deepEqual(focus.map((block) => block.title), ['Звонок клиенту', 'Глубокая работа'])
  assert.equal(result.blocks.some((block) => block.title === 'Разбор стратегии'), false)
  assert.equal(result.questions.length, 1)
  assert.match(result.questions[0] ?? '', /Защищённый блок «Разбор стратегии» пересекается со встречей/)
  assert.equal(result.summary, 'встреч 1, задач к сроку 0, просрочено 0, фокус-блоков 2')
})

test('задача сдвигается на свободный слот, если 09:00 занято встречей', () => {
  const result = plan({
    tasks: [task({ id: 't1', title: 'Ответить на письмо' })],
    events: [event('ev-1', '09:00', '09:30', 'Созвон')],
  })

  const taskBlock = result.blocks.find((block) => block.kind === 'задача')
  assert.ok(taskBlock !== undefined, 'задача не попала в план')
  assert.equal(taskBlock.start, '2026-12-07T09:30:00.000Z')
  assert.equal(taskBlock.end, '2026-12-07T10:00:00.000Z')
})

test('задача перешагивает две занятые получасовки и встаёт в 10:00', () => {
  const result = plan({
    tasks: [task({ id: 't1' })],
    events: [event('ev-1', '09:00', '10:00', 'Созвон'), event('ev-2', '10:30', '11:00', 'Разбор')],
  })

  const taskBlock = result.blocks.find((block) => block.kind === 'задача')
  assert.ok(taskBlock !== undefined)
  assert.equal(taskBlock.start, '2026-12-07T10:00:00.000Z')
  assert.equal(taskBlock.end, '2026-12-07T10:30:00.000Z')
})

test('8 попыток исчерпаны — задача не поставлена, есть вопрос', () => {
  const result = plan({
    tasks: [task({ id: 't1', title: 'Позвонить в банк' })],
    events: [event('ev-1', '09:00', '13:00', 'Стратегическая сессия')],
  })

  assert.equal(result.blocks.some((block) => block.kind === 'задача'), false)
  assert.equal(result.blocks.length, 1)
  assert.equal(result.questions.length, 1)
  assert.match(result.questions[0] ?? '', /нет свободного слота с 09:00 за 8 попыток/)
  assert.equal(result.summary, 'встреч 1, задач к сроку 1, просрочено 0, фокус-блоков 0')
})

test('детерминизм: порядок входа не влияет, вход не мутируется, Date.now не участвует', () => {
  const tasks = [
    task({ id: 'b', title: 'Низкий приоритет', priority: 'low' }),
    task({ id: 'a', title: 'Высокий приоритет', priority: 'high' }),
  ]
  const events = [event('ev-2', '12:00', '12:30', 'Обед'), event('ev-1', '09:30', '10:00', 'Созвон')]
  const input: DayPlanInput = { date: DATE, tasks, events }
  const snapshot = JSON.stringify(input)

  const first = buildDayPlan(input)
  const second = buildDayPlan({ date: DATE, tasks: [...tasks].reverse(), events: [...events].reverse() })

  assert.deepEqual(first, second)
  assert.equal(JSON.stringify(input), snapshot, 'вход изменён')
  assert.deepEqual(
    first.blocks.filter((block) => block.kind === 'задача').map((block) => block.title),
    ['Высокий приоритет', 'Низкий приоритет'],
  )
  // 09:00 занимает задача с высоким приоритетом; вторая перешагивает 09:00, 09:30 и встаёт в 10:00.
  assert.deepEqual(
    first.blocks.map((block) => block.start),
    ['2026-12-07T09:00:00.000Z', '2026-12-07T09:30:00.000Z', '2026-12-07T10:00:00.000Z', '2026-12-07T12:00:00.000Z'],
  )
  for (const block of first.blocks) {
    assert.match(block.start, /^2026-12-07T\d{2}:\d{2}:00\.000Z$/)
  }
})

test('1:1 и стратегия из календаря становятся защищёнными блоками', () => {
  const events = [
    event('ev-1', '10:00', '10:30', '1:1 с Оксаной'),
    event('ev-2', '11:00', '12:00', 'Стратегическая сессия'),
    event('ev-3', '13:00', '13:30', 'Обед'),
  ]
  assert.equal(isProtectedEvent(events[0]), true)
  assert.equal(isProtectedEvent(events[1]), true)
  assert.equal(isProtectedEvent(events[2]), false)
  const blocks = protectedFromEvents(events)
  assert.deepEqual(blocks.map((b) => b.title), ['1:1 с Оксаной', 'Стратегическая сессия'])
  assert.equal(blocks[0].start, events[0].start)
})
