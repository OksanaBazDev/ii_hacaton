// FILE: workplace/src/agent/tasks/day-plan.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Собирает детерминированный план дня руководителя из встреч, задач и защищённых блоков.
//   SCOPE: отбор встреч дня, overdue, поиск свободного слота для задач к сроку (09:00, шаг 30 мин,
//          не более 8 попыток), проверка защищённых блоков на пересечение со встречами, questions, summary.
//   DEPENDS: только стандартная библиотека JS; часы (Date.now), сеть, LLM и БД не используются.
//   LINKS: docs/implementation-plan.md (M5), docs/spec.md, tests/unit/day-plan.test.ts
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   PlanTask - задача внешнего источника; due в ISO-8601 или YYYY-MM-DD, либо null.
//   PlanEvent - встреча дня; start/end в ISO-8601.
//   ProtectedBlock - защищённый блок времени руководителя (фокус).
//   DayPlanInput - вход сборки плана: дата, задачи, встречи, защищённые блоки.
//   DayPlanBlockKind - вид блока: 'встреча' | 'задача' | 'фокус'.
//   DayPlanBlock - блок плана; start/end нормализованы в ISO-8601 (UTC).
//   DayPlan - результат: блоки по времени, overdue, questions, summary.
//   buildDayPlan - чистая сборка плана дня; единственный побочный эффект — RangeError на битую дату.
// END_MODULE_MAP

const MINUTE_MS = 60_000
const SLOT_MS = 30 * MINUTE_MS
const DAY_MS = 24 * 60 * MINUTE_MS
const DAY_ANCHOR_OFFSET_MS = 9 * 60 * MINUTE_MS
const MAX_SLOT_ATTEMPTS = 8
const CLOSED_STATUSES: ReadonlySet<string> = new Set(['done', 'cancelled', 'canceled'])

export interface PlanTask {
  id: string
  title: string
  status: string
  priority: string
  due: string | null
  project?: string | null
}

export interface PlanEvent {
  uid: string
  summary: string
  start: string
  end: string
  categories: string[]
  attendees?: string[]
}

export interface ProtectedBlock {
  start: string
  end: string
  title: string
}

export interface DayPlanInput {
  date: string
  tasks: PlanTask[]
  events: PlanEvent[]
  protectedBlocks?: ProtectedBlock[]
}

// События календаря, которые считаются защищённым временем: 1:1, стратегия, фокус.
const PROTECTED_TITLE = /(^|\b)(1\s*:\s*1|one[- ]on[- ]one|стратег|фокус|защищ)/iu

export function isProtectedEvent(event: PlanEvent): boolean {
  return PROTECTED_TITLE.test(event.summary)
}

export function protectedFromEvents(events: PlanEvent[]): ProtectedBlock[] {
  return events
    .filter(isProtectedEvent)
    .map((e) => ({ start: e.start, end: e.end, title: e.summary }))
}

export type DayPlanBlockKind = 'встреча' | 'задача' | 'фокус'

export interface DayPlanBlock {
  start: string
  end: string
  title: string
  kind: DayPlanBlockKind
  sourceId?: string
}

export interface DayPlan {
  date: string
  blocks: DayPlanBlock[]
  overdue: PlanTask[]
  questions: string[]
  summary: string
}

interface BusySlot {
  start: number
  end: number
}

interface PreparedMeeting {
  uid: string
  summary: string
  startMs: number
  endMs: number
}

const KIND_RANK: Readonly<Record<DayPlanBlockKind, number>> = {
  'встреча': 0,
  'фокус': 1,
  'задача': 2,
}

const PRIORITY_RANK: Readonly<Record<string, number>> = {
  critical: 0,
  blocker: 0,
  urgent: 0,
  high: 0,
  medium: 1,
  normal: 1,
  standard: 1,
  low: 2,
}

// START_METHOD_toMs
// START_CONTRACT: toMs
//   PURPOSE: Разбирает ISO-8601 или YYYY-MM-DD в epoch-миллисекунды без обращения к текущему времени.
//   INPUTS: { value: string | null | undefined - метка времени }
//   OUTPUTS: number | null - миллисекунды UTC или null для пустой/битой метки
//   SIDE_EFFECTS: нет
//   LINKS: buildDayPlan
// END_CONTRACT: toMs
function toMs(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}
// END_METHOD_toMs

// START_METHOD_dayKey
// START_CONTRACT: dayKey
//   PURPOSE: Приводит due к календарному дню YYYY-MM-DD (UTC), чтобы сравнивать сроки без времени.
//   INPUTS: { value: string | null | undefined - ISO-8601 или YYYY-MM-DD }
//   OUTPUTS: string | null - YYYY-MM-DD или null для пустой/битой метки
//   SIDE_EFFECTS: нет
//   LINKS: toMs, buildDayPlan
// END_CONTRACT: dayKey
function dayKey(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim())
  if (match !== null) return match[1]
  const ms = toMs(value)
  return ms === null ? null : new Date(ms).toISOString().slice(0, 10)
}
// END_METHOD_dayKey

function compareText(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

function priorityOf(task: PlanTask): number {
  return PRIORITY_RANK[task.priority.trim().toLowerCase()] ?? 1
}

function isOpen(task: PlanTask): boolean {
  return !CLOSED_STATUSES.has(task.status.trim().toLowerCase())
}

// START_BLOCK_COMPARE_TASKS
// Порядок задач детерминирован: важность -> срок -> id. localeCompare не используется,
// чтобы результат не зависел от ICU/локали.
function compareTasks(a: PlanTask, b: PlanTask): number {
  return (
    priorityOf(a) - priorityOf(b) ||
    compareText(a.due ?? '', b.due ?? '') ||
    compareText(a.id, b.id)
  )
}

function compareMeetings(a: PreparedMeeting, b: PreparedMeeting): number {
  return a.startMs - b.startMs || a.endMs - b.endMs || compareText(a.uid, b.uid)
}

function compareBlocks(a: DayPlanBlock, b: DayPlanBlock): number {
  return (
    Date.parse(a.start) - Date.parse(b.start) ||
    Date.parse(a.end) - Date.parse(b.end) ||
    KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
    compareText(a.title, b.title) ||
    compareText(a.sourceId ?? '', b.sourceId ?? '')
  )
}
// END_BLOCK_COMPARE_TASKS

function intersects(busy: readonly BusySlot[], start: number, end: number): boolean {
  return busy.some((slot) => start < slot.end && slot.start < end)
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

// START_METHOD_buildDayPlan
// START_CONTRACT: buildDayPlan
//   PURPOSE: Собирает план дня: встречи дня, задачи к сроку в свободных слотах, защищённые блоки,
//            просрочки и предупреждения; порядок блоков — по времени начала.
//   INPUTS: { input: DayPlanInput - дата YYYY-MM-DD, задачи, встречи, защищённые блоки }
//   OUTPUTS: DayPlan - блоки, overdue, questions, summary; все метки времени в ISO-8601 UTC
//   SIDE_EFFECTS: нет; вход не мутируется; Date.now не вызывается
//   LINKS: toMs, dayKey, compareBlocks, tests/unit/day-plan.test.ts
// END_CONTRACT: buildDayPlan
export function buildDayPlan(input: DayPlanInput): DayPlan {
  // START_BLOCK_PREPARE_DAY_WINDOW
  const dayStartMs = toMs(`${input.date}T00:00:00.000Z`)
  if (dayStartMs === null) {
    throw new RangeError(`DayPlanInput.date: ожидается YYYY-MM-DD, получено «${input.date}»`)
  }
  const dayEndMs = dayStartMs + DAY_MS
  const dateKey = new Date(dayStartMs).toISOString().slice(0, 10)
  const tasks = input.tasks ?? []
  const events = input.events ?? []
  const protectedBlocks = input.protectedBlocks ?? []
  // END_BLOCK_PREPARE_DAY_WINDOW

  // START_BLOCK_COLLECT_MEETINGS
  // Встреча дня — та, что пересекает полуинтервал [00:00, 24:00) этой даты. Битые интервалы пропускаются.
  const meetings: PreparedMeeting[] = []
  for (const event of events) {
    const startMs = toMs(event.start)
    const endMs = toMs(event.end)
    if (startMs === null || endMs === null || endMs <= startMs) continue
    if (startMs >= dayEndMs || endMs <= dayStartMs) continue
    meetings.push({ uid: event.uid, summary: event.summary, startMs, endMs })
  }
  meetings.sort(compareMeetings)

  const blocks: DayPlanBlock[] = []
  const meetingBusy: BusySlot[] = []
  for (const meeting of meetings) {
    blocks.push({
      start: iso(meeting.startMs),
      end: iso(meeting.endMs),
      title: meeting.summary,
      kind: 'встреча',
      sourceId: meeting.uid,
    })
    meetingBusy.push({ start: meeting.startMs, end: meeting.endMs })
  }
  // END_BLOCK_COLLECT_MEETINGS

  // START_BLOCK_COLLECT_OVERDUE
  // Просрочка: срок строго раньше дня и задача не закрыта. Задачи без срока не просрочены.
  const overdue: PlanTask[] = []
  const questions: string[] = []
  for (const task of [...tasks].sort(compareTasks)) {
    if (!isOpen(task)) continue
    const dueDay = dayKey(task.due)
    if (dueDay === null || dueDay >= dateKey) continue
    overdue.push(task)
  }
  for (const task of overdue) {
    questions.push(`Просрочено: ${task.title} (срок ${dayKey(task.due) ?? 'не указан'})`)
  }
  // END_BLOCK_COLLECT_OVERDUE

  // START_BLOCK_PLACE_PROTECTED_BLOCKS
  // Защищённые блоки ставятся до задач: так задача не займёт защищённое время.
  // Пересечение со встречей — блок не добавляется, в questions уходит предупреждение.
  const busy: BusySlot[] = [...meetingBusy]
  let focusAdded = 0
  const protectedSorted = [...protectedBlocks].sort(
    (a, b) =>
      (toMs(a.start) ?? Number.POSITIVE_INFINITY) - (toMs(b.start) ?? Number.POSITIVE_INFINITY) ||
      compareText(a.title, b.title),
  )
  for (const block of protectedSorted) {
    const startMs = toMs(block.start)
    const endMs = toMs(block.end)
    if (startMs === null || endMs === null || endMs <= startMs) continue
    if (intersects(meetingBusy, startMs, endMs)) {
      questions.push(`Защищённый блок «${block.title}» пересекается со встречей — не добавлен`)
      continue
    }
    blocks.push({
      start: iso(startMs),
      end: iso(endMs),
      title: block.title,
      kind: 'фокус',
    })
    busy.push({ start: startMs, end: endMs })
    focusAdded++
  }
  // END_BLOCK_PLACE_PROTECTED_BLOCKS

  // START_BLOCK_PLACE_TASKS
  // Задачи к сроку: 09:00 + 30 мин, до 8 попыток. Слот свободен, если не пересекает ни встречу,
  // ни принятый защищённый блок, ни уже поставленную задачу. Пересечение границами не считается.
  const dueToday = tasks
    .filter((task) => isOpen(task) && dayKey(task.due) === dateKey)
    .sort(compareTasks)
  const anchorMs = dayStartMs + DAY_ANCHOR_OFFSET_MS
  for (const task of dueToday) {
    let placed = false
    for (let attempt = 0; attempt < MAX_SLOT_ATTEMPTS; attempt++) {
      const startMs = anchorMs + attempt * SLOT_MS
      const endMs = startMs + SLOT_MS
      if (intersects(busy, startMs, endMs)) continue
      blocks.push({
        start: iso(startMs),
        end: iso(endMs),
        title: task.title,
        kind: 'задача',
        sourceId: task.id,
      })
      busy.push({ start: startMs, end: endMs })
      placed = true
      break
    }
    if (!placed) {
      questions.push(
        `Задача «${task.title}»: нет свободного слота с 09:00 за ${MAX_SLOT_ATTEMPTS} попыток по 30 минут`,
      )
    }
  }
  // END_BLOCK_PLACE_TASKS

  // START_BLOCK_BUILD_RESULT
  blocks.sort(compareBlocks)
  const summary =
    `встреч ${meetings.length}, задач к сроку ${dueToday.length}, ` +
    `просрочено ${overdue.length}, фокус-блоков ${focusAdded}`
  return { date: dateKey, blocks, overdue, questions, summary }
  // END_BLOCK_BUILD_RESULT
}
// END_METHOD_buildDayPlan
