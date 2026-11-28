// FILE: workplace/src/ingest/calendar-store.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Хранит события календаря в SQLite и импортирует их из ICS-парсера идемпотентно.
//   SCOPE: миграция calendar_event (CREATE TABLE IF NOT EXISTS + индекс), идемпотентный импорт
//          с id = sha1(tenant|uid|start), выборка по окну и по дате YYYY-MM-DD с UTC-границами дня,
//          устойчивое чтение JSON-полей (битый JSON → []).
//   DEPENDS: src/db.ts (тип Db; openDb вызывает снаружи), src/ingest/calendar.ts (тип CalendarEvent),
//            node:crypto.
//   LINKS: tests/integration/calendar-store.test.ts
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   CalendarImportResult - статистика импорта: imported и duplicates.
//   calendarEventId - детерминированный id события: sha1(tenant|uid|start) в hex.
//   ensureCalendarTable - создаёт calendar_event и индекс, если их нет (идемпотентно).
//   importCalendarEvents - пишет события пачкой, повторный импорт даёт duplicates, а не дубли.
//   eventsBetween - события, пересекающиеся с окном [fromIso, toIso), по возрастанию start.
//   eventsForDay - события даты YYYY-MM-DD; границы суток считаются в UTC.
// END_MODULE_MAP

import { createHash } from 'node:crypto'
import type { Db } from '../db.ts'
import type { CalendarEvent } from './calendar.ts'

const DAY_MS = 86_400_000
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/

export interface CalendarImportResult {
  imported: number
  duplicates: number
}

// Строка таблицы как её отдаёт SQLite (snake_case, json-поля могут быть испорчены).
interface CalendarRow {
  uid: string
  summary: string | null
  start_at: string
  end_at: string
  categories: string | null
  organizer: string | null
  attendees: string | null
  recurring: number | null
  link: string | null
}

// Нормализованное событие, готовое к вставке.
interface PreparedEvent {
  id: string
  tenantId: string
  uid: string
  summary: string
  startAt: string
  endAt: string
  categories: string
  organizer: string | null
  attendees: string
  recurring: number
  link: string | null
}

// START_METHOD_ensureCalendarTable
// START_CONTRACT: ensureCalendarTable
//   PURPOSE: Создаёт таблицу calendar_event и индекс по (tenant_id, start_at), если их ещё нет.
//            Миграция идемпотентна и вызывается из каждой публичной функции.
//   INPUTS: { db: Db - открытая база (см. openDb) }
//   OUTPUTS: void
//   SIDE_EFFECTS: DDL в SQLite (CREATE TABLE IF NOT EXISTS, CREATE INDEX IF NOT EXISTS)
//   LINKS: importCalendarEvents, eventsBetween, eventsForDay, tests/integration/calendar-store.test.ts
// END_CONTRACT: ensureCalendarTable
export function ensureCalendarTable(db: Db): void {
  // START_BLOCK_ENSURE_TABLE
  db.exec(`CREATE TABLE IF NOT EXISTS calendar_event (
    id          TEXT PRIMARY KEY,
    tenant_id   TEXT NOT NULL,
    uid         TEXT NOT NULL,
    summary     TEXT NOT NULL DEFAULT '',
    start_at    TEXT NOT NULL,
    end_at      TEXT NOT NULL,
    categories  TEXT NOT NULL DEFAULT '[]',
    organizer   TEXT,
    attendees   TEXT NOT NULL DEFAULT '[]',
    recurring   INTEGER NOT NULL DEFAULT 0,
    link        TEXT,
    imported_at TEXT NOT NULL,
    UNIQUE (uid, start_at, tenant_id)
  )`)
  // END_BLOCK_ENSURE_TABLE

  // START_BLOCK_ENSURE_LINK_COLUMN
  const columns = (db.prepare('PRAGMA table_info(calendar_event)').all() as { name: string }[]).map((c) => c.name)
  if (!columns.includes('link')) db.exec('ALTER TABLE calendar_event ADD COLUMN link TEXT')
  // END_BLOCK_ENSURE_LINK_COLUMN

  // START_BLOCK_ENSURE_INDEX
  db.exec('CREATE INDEX IF NOT EXISTS calendar_event_tenant_start ON calendar_event(tenant_id, start_at)')
  // END_BLOCK_ENSURE_INDEX
}
// END_METHOD_ensureCalendarTable

// START_METHOD_calendarEventId
// START_CONTRACT: calendarEventId
//   PURPOSE: Считает устойчивый id события: sha1 от "tenant|uid|start". Старт канонизируется
//            в ISO (как toISOString), поэтому один и тот же момент в разных записях даёт один id.
//   INPUTS: { tenantId: string; uid: string; startIso: string - начало события в ISO }
//   OUTPUTS: string - 40 hex-символов sha1
//   SIDE_EFFECTS: нет
//   LINKS: importCalendarEvents, tests/integration/calendar-store.test.ts
// END_CONTRACT: calendarEventId
export function calendarEventId(tenantId: string, uid: string, startIso: string): string {
  const start = canonicalIso(startIso) ?? startIso
  return createHash('sha1').update(`${tenantId}|${uid}|${start}`).digest('hex')
}
// END_METHOD_calendarEventId

// START_METHOD_importCalendarEvents
// START_CONTRACT: importCalendarEvents
//   PURPOSE: Идемпотентно пишет события в calendar_event одной транзакцией. Повторный импорт тех же
//            событий не создаёт строк: конфликт по id/UNIQUE(uid, start_at, tenant_id) гасится
//            INSERT OR IGNORE и считается в duplicates.
//   INPUTS: { db: Db; events: CalendarEvent[] - события из parseIcs; tenantId: string - владелец }
//   OUTPUTS: CalendarImportResult - imported (новые строки), duplicates (уже были)
//   SIDE_EFFECTS: записи в calendar_event
//   LINKS: ensureCalendarTable, calendarEventId, prepareEvent
// END_CONTRACT: importCalendarEvents
export function importCalendarEvents(
  db: Db,
  events: CalendarEvent[],
  tenantId: string,
): CalendarImportResult {
  ensureCalendarTable(db)

  // START_BLOCK_IMPORT_PREPARE
  const batch: PreparedEvent[] = []
  for (const event of events) {
    const prepared = prepareEvent(event, tenantId)
    if (prepared !== null) batch.push(prepared)
  }
  // END_BLOCK_IMPORT_PREPARE

  // START_BLOCK_IMPORT_WRITE
  const insert = db.prepare(
    `INSERT OR IGNORE INTO calendar_event
       (id, tenant_id, uid, summary, start_at, end_at, categories, organizer, attendees, recurring, link, imported_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  let imported = 0
  let duplicates = 0
  const write = db.transaction((items: readonly PreparedEvent[]) => {
    const importedAt = new Date().toISOString()
    for (const item of items) {
      const result = insert.run(
        item.id,
        item.tenantId,
        item.uid,
        item.summary,
        item.startAt,
        item.endAt,
        item.categories,
        item.organizer,
        item.attendees,
        item.recurring,
        item.link,
        importedAt,
      )
      if (result.changes > 0) imported += 1
      else duplicates += 1
    }
  })
  write(batch)
  return { imported, duplicates }
  // END_BLOCK_IMPORT_WRITE
}
// END_METHOD_importCalendarEvents

// START_METHOD_eventsBetween
// START_CONTRACT: eventsBetween
//   PURPOSE: Отдаёт события тенанта, пересекающиеся с полуинтервалом [fromIso, toIso), по возрастанию start.
//            Пересечение: start_at < to и (end_at > from или start_at >= from) — так событие нулевой
//            длины на границе окна попадает в выборку, а касание концом не считается пересечением.
//   INPUTS: { db: Db; tenantId: string; fromIso: string; toIso: string - границы окна в ISO }
//   OUTPUTS: CalendarEvent[] - события по возрастанию start (при равном start — по uid); [] для битых границ
//   SIDE_EFFECTS: читает calendar_event (при отсутствии таблицы создаёт её)
//   LINKS: ensureCalendarTable, eventsForDay, toCalendarEvent
// END_CONTRACT: eventsBetween
export function eventsBetween(
  db: Db,
  tenantId: string,
  fromIso: string,
  toIso: string,
): CalendarEvent[] {
  ensureCalendarTable(db)

  // START_BLOCK_BETWEEN_GUARD
  // Границы канонизируются: start_at хранится как toISOString, и только в этом виде
  // лексикографическое сравнение TEXT совпадает с хронологическим.
  const from = canonicalIso(fromIso)
  const to = canonicalIso(toIso)
  if (from === null || to === null || from >= to) return []
  // END_BLOCK_BETWEEN_GUARD

  // START_BLOCK_BETWEEN_READ
  const rows = db.prepare(
    `SELECT uid, summary, start_at, end_at, categories, organizer, attendees, recurring, link
       FROM calendar_event
      WHERE tenant_id = ? AND start_at < ? AND (end_at > ? OR start_at >= ?)
      ORDER BY start_at ASC, uid ASC`,
  ).all(tenantId, to, from, from) as CalendarRow[]
  return rows.map((row) => toCalendarEvent(row))
  // END_BLOCK_BETWEEN_READ
}
// END_METHOD_eventsBetween

// START_METHOD_eventsForDay
// START_CONTRACT: eventsForDay
//   PURPOSE: Отдаёт события даты YYYY-MM-DD. Сутки считаются в UTC: начало — new Date(date + 'T00:00:00Z'),
//            конец — +24 часа; локальная зона машины не участвует, поэтому результат одинаков
//            на любой TZ и DST.
//   INPUTS: { db: Db; tenantId: string; date: string - календарная дата YYYY-MM-DD }
//   OUTPUTS: CalendarEvent[] - события дня по возрастанию start; [] для неверной даты
//   SIDE_EFFECTS: читает calendar_event через eventsBetween
//   LINKS: eventsBetween, tests/integration/calendar-store.test.ts
// END_CONTRACT: eventsForDay
export function eventsForDay(db: Db, tenantId: string, date: string): CalendarEvent[] {
  // START_BLOCK_DAY_BOUNDS
  if (!DATE_ONLY_RE.test(date)) return []
  const dayStart = new Date(`${date}T00:00:00Z`)
  const dayStartMs = dayStart.getTime()
  if (!Number.isFinite(dayStartMs)) return []
  const dayEnd = new Date(dayStartMs + DAY_MS)
  // END_BLOCK_DAY_BOUNDS

  // START_BLOCK_DAY_READ
  return eventsBetween(db, tenantId, dayStart.toISOString(), dayEnd.toISOString())
  // END_BLOCK_DAY_READ
}
// END_METHOD_eventsForDay

// START_METHOD_prepareEvent
// START_CONTRACT: prepareEvent
//   PURPOSE: Приводит CalendarEvent к строке таблицы: канонизирует даты, сериализует списки в JSON,
//            считает id. Событие без uid или с неразбираемой датой отбрасывается (null), чтобы в базе
//            не появлялись записи, которые невозможно прочитать обратно.
//   INPUTS: { event: CalendarEvent; tenantId: string }
//   OUTPUTS: PreparedEvent | null - null для отбракованного события
//   SIDE_EFFECTS: нет
//   LINKS: calendarEventId, importCalendarEvents
// END_CONTRACT: prepareEvent
function prepareEvent(event: CalendarEvent, tenantId: string): PreparedEvent | null {
  // START_BLOCK_PREPARE_GUARD
  const uid = typeof event.uid === 'string' ? event.uid.trim() : ''
  if (uid.length === 0) return null
  const startAt = canonicalIso(event.start)
  const endAt = canonicalIso(event.end)
  if (startAt === null || endAt === null) return null
  // END_BLOCK_PREPARE_GUARD

  // START_BLOCK_PREPARE_FIELDS
  const organizer = typeof event.organizer === 'string' && event.organizer.length > 0 ? event.organizer : null
  return {
    id: calendarEventId(tenantId, uid, startAt),
    tenantId,
    uid,
    summary: typeof event.summary === 'string' ? event.summary : '',
    startAt,
    endAt,
    categories: JSON.stringify(stringList(event.categories)),
    organizer,
    attendees: JSON.stringify(stringList(event.attendees)),
    recurring: event.recurring ? 1 : 0,
    link: typeof event.link === 'string' && event.link.length > 0 ? event.link : null,
  }
  // END_BLOCK_PREPARE_FIELDS
}
// END_METHOD_prepareEvent

// START_METHOD_toCalendarEvent
// START_CONTRACT: toCalendarEvent
//   PURPOSE: Собирает CalendarEvent из строки таблицы. JSON-поля читаются терпимо: битый JSON или
//            не-массив дают [] и не ломают чтение остальных событий.
//   INPUTS: { row: CalendarRow }
//   OUTPUTS: CalendarEvent
//   SIDE_EFFECTS: нет
//   LINKS: parseJsonList, eventsBetween
// END_CONTRACT: toCalendarEvent
function toCalendarEvent(row: CalendarRow): CalendarEvent {
  // START_BLOCK_ROW_FIELDS
  const event: CalendarEvent = {
    uid: row.uid,
    summary: row.summary ?? '',
    start: row.start_at,
    end: row.end_at,
    categories: parseJsonList(row.categories),
    attendees: parseJsonList(row.attendees),
    recurring: Number(row.recurring) === 1,
  }
  if (row.organizer !== null && row.organizer !== undefined && row.organizer.length > 0) {
    event.organizer = row.organizer
  }
  if (row.link) event.link = row.link
  return event
  // END_BLOCK_ROW_FIELDS
}
// END_METHOD_toCalendarEvent

// START_METHOD_parseJsonList
// START_CONTRACT: parseJsonList
//   PURPOSE: Разбирает TEXT-колонку со списком строк. Любой сбой (null, пустая строка, битый JSON,
//            не-массив) даёт пустой список: повреждённая запись не должна ломать чтение дня.
//   INPUTS: { raw: string | null - содержимое json-колонки }
//   OUTPUTS: string[] - только строковые элементы
//   SIDE_EFFECTS: нет
//   LINKS: toCalendarEvent
// END_CONTRACT: parseJsonList
function parseJsonList(raw: string | null): string[] {
  // START_BLOCK_JSON_GUARD
  if (typeof raw !== 'string' || raw.length === 0) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  return parsed.filter((item): item is string => typeof item === 'string')
  // END_BLOCK_JSON_GUARD
}
// END_METHOD_parseJsonList

// START_METHOD_stringList
// START_CONTRACT: stringList
//   PURPOSE: Готовит список строк к записи: отбрасывает не-строки и пустые значения.
//   INPUTS: { value: unknown - поле события categories/attendees }
//   OUTPUTS: string[]
//   SIDE_EFFECTS: нет
//   LINKS: prepareEvent
// END_CONTRACT: stringList
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}
// END_METHOD_stringList

// START_METHOD_canonicalIso
// START_CONTRACT: canonicalIso
//   PURPOSE: Приводит дату к каноническому ISO (формат toISOString) для сравнения TEXT-колонок
//            и для вычисления id. Нужен, потому что "…T00:00:00Z" и "…T00:00:00.000Z" лексикографически
//            различны, хотя означают один момент.
//   INPUTS: { value: string }
//   OUTPUTS: string | null - канонический ISO или null для пустой/битой даты
//   SIDE_EFFECTS: нет
//   LINKS: calendarEventId, prepareEvent, eventsBetween
// END_CONTRACT: canonicalIso
function canonicalIso(value: string): string | null {
  if (typeof value !== 'string' || value.length === 0) return null
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null
}
// END_METHOD_canonicalIso

// START_CHANGE_SUMMARY
//   LAST_CHANGE: [v1.0.0 - первичная реализация: calendar_event с UNIQUE(uid, start_at, tenant_id),
//                 идемпотентный импорт через sha1(tenant|uid|start) и INSERT OR IGNORE,
//                 выборка по окну/дню с UTC-границами суток, терпимое чтение JSON-полей.]
// END_CHANGE_SUMMARY
