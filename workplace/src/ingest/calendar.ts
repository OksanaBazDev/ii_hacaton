// FILE: workplace/src/ingest/calendar.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Разбирает iCalendar (RFC 5545) в плоский список событий календаря и проверяет пересечения интервалов.
//   SCOPE: VCALENDAR/VEVENT, unfolding, DTSTART/DTEND (UTC, TZID, floating, all-day), SUMMARY, CATEGORIES,
//          ORGANIZER, ATTENDEE, простое RRULE FREQ=WEEKLY (COUNT/UNTIL/INTERVAL), окно развёртывания,
//          busyIntervals, overlaps.
//   DEPENDS: только стандартная библиотека Node/JS (Intl для TZID); внешних зависимостей нет.
//   LINKS: tests/unit/calendar.test.ts, tests/fixtures/calendar.ics
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   CalendarEvent - нормализованное событие календаря.
//   CalendarInterval - интервал занятости в ISO-строках.
//   TimeSpan - интервал, допускающий Date или ISO-строку.
//   IcsOptions - окно развёртывания повторяющихся событий.
//   parseIcs - разбирает ICS-текст в массив событий.
//   busyIntervals - сливает занятость событий в интервалы внутри окна.
//   overlaps - проверяет пересечение двух интервалов.
// END_MODULE_MAP

const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
const DEFAULT_DURATION_MS = 30 * MINUTE_MS
const MAX_OCCURRENCES = 100
const MAX_ITERATIONS = 10_000

const DATE_TIME_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i
const DATE_ONLY_RE = /^(\d{4})(\d{2})(\d{2})$/

export interface CalendarEvent {
  uid: string
  summary: string
  start: string
  end: string
  categories: string[]
  organizer?: string
  attendees: string[]
  recurring: boolean
  link?: string
  placeholder?: boolean
}

export interface CalendarInterval {
  start: string
  end: string
}

export interface TimeSpan {
  start: string | Date
  end: string | Date
}

export interface IcsOptions {
  expandFrom?: Date
  expandTo?: Date
}

interface RawProperty {
  name: string
  params: Map<string, string>
  value: string
}

interface RecurrenceRule {
  freq: string
  interval: number
  count?: number
  until?: number
}

interface RawInterval {
  start: number
  end: number
}

interface BuiltEvent {
  startMs: number
  event: CalendarEvent
}

interface ParseWindow {
  windowed: boolean
  start: number
  end: number
}

// START_METHOD_parseIcs
// START_CONTRACT: parseIcs
//   PURPOSE: Разбирает текст ICS и возвращает нормализованные события; повторяющиеся WEEKLY-события
//            разворачивает в окне expandFrom/expandTo (не более 100 вхождений на событие).
//   INPUTS: { text: string - содержимое .ics; opts?: IcsOptions - окно развёртывания }
//   OUTPUTS: CalendarEvent[] - события по возрастанию start; пустой массив для пустого/битого текста
//   SIDE_EFFECTS: нет
//   LINKS: buildEvents, expandWeekly, tests/unit/calendar.test.ts
// END_CONTRACT: parseIcs
export function parseIcs(text: string, opts: IcsOptions = {}): CalendarEvent[] {
  // START_BLOCK_PARSE_ICS_GUARD
  if (typeof text !== 'string') return []
  const source = text.replace(/^\uFEFF/, '')
  if (source.trim().length === 0) return []
  // END_BLOCK_PARSE_ICS_GUARD

  // START_BLOCK_PARSE_ICS_WINDOW
  const windowed = opts.expandFrom !== undefined || opts.expandTo !== undefined
  const window: ParseWindow = {
    windowed,
    start: windowBound(opts.expandFrom, Number.NEGATIVE_INFINITY),
    end: windowBound(opts.expandTo, Number.POSITIVE_INFINITY),
  }
  // END_BLOCK_PARSE_ICS_WINDOW

  // START_BLOCK_PARSE_ICS_COLLECT
  const blocks = collectEventBlocks(unfoldLines(source))
  const built: BuiltEvent[] = []
  for (let index = 0; index < blocks.length; index += 1) {
    built.push(...buildEvents(blocks[index], index, window))
  }
  // END_BLOCK_PARSE_ICS_COLLECT

  // START_BLOCK_PARSE_ICS_SORT
  built.sort((a, b) => a.startMs - b.startMs || a.event.summary.localeCompare(b.event.summary))
  return built.map((item) => item.event)
  // END_BLOCK_PARSE_ICS_SORT
}
// END_METHOD_parseIcs

// START_METHOD_busyIntervals
// START_CONTRACT: busyIntervals
//   PURPOSE: Собирает занятость событий внутри окна [from, to), обрезает по окну и сливает пересечения.
//   INPUTS: { events: события с полями start/end; from: Date|string - начало окна; to: Date|string - конец окна }
//   OUTPUTS: CalendarInterval[] - слитые интервалы в ISO-строках по возрастанию start
//   SIDE_EFFECTS: нет
//   LINKS: overlaps, tests/unit/calendar.test.ts
// END_CONTRACT: busyIntervals
export function busyIntervals(
  events: ReadonlyArray<Pick<CalendarEvent, 'start' | 'end'>>,
  from: Date | string,
  to: Date | string,
): CalendarInterval[] {
  // START_BLOCK_BUSY_GUARD
  const fromMs = toTimestamp(from)
  const toMs = toTimestamp(to)
  if (fromMs === null || toMs === null || fromMs >= toMs) return []
  // END_BLOCK_BUSY_GUARD

  // START_BLOCK_BUSY_CLIP
  const raw: RawInterval[] = []
  for (const event of events) {
    const startMs = toTimestamp(event.start)
    const endMs = toTimestamp(event.end)
    if (startMs === null || endMs === null || endMs <= startMs) continue
    const clippedStart = Math.max(startMs, fromMs)
    const clippedEnd = Math.min(endMs, toMs)
    if (clippedEnd <= clippedStart) continue
    raw.push({ start: clippedStart, end: clippedEnd })
  }
  // END_BLOCK_BUSY_CLIP

  // START_BLOCK_BUSY_MERGE
  raw.sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: RawInterval[] = []
  for (const current of raw) {
    const last = merged[merged.length - 1]
    if (last !== undefined && current.start <= last.end) {
      last.end = Math.max(last.end, current.end)
    } else {
      merged.push({ start: current.start, end: current.end })
    }
  }
  return merged.map((interval) => ({
    start: new Date(interval.start).toISOString(),
    end: new Date(interval.end).toISOString(),
  }))
  // END_BLOCK_BUSY_MERGE
}
// END_METHOD_busyIntervals

// START_METHOD_overlaps
// START_CONTRACT: overlaps
//   PURPOSE: Проверяет пересечение двух полуинтервалов [start, end): касание границами не считается пересечением.
//   INPUTS: { a: TimeSpan; b: TimeSpan - интервалы в Date или ISO-строках }
//   OUTPUTS: boolean - true, если интервалы пересекаются; false для битых дат
//   SIDE_EFFECTS: нет
//   LINKS: busyIntervals, tests/unit/calendar.test.ts
// END_CONTRACT: overlaps
export function overlaps(a: TimeSpan, b: TimeSpan): boolean {
  const aStart = toTimestamp(a.start)
  const aEnd = toTimestamp(a.end)
  const bStart = toTimestamp(b.start)
  const bEnd = toTimestamp(b.end)
  if (aStart === null || aEnd === null || bStart === null || bEnd === null) return false
  return aStart < bEnd && bStart < aEnd
}
// END_METHOD_overlaps

// START_METHOD_unfoldLines
// START_CONTRACT: unfoldLines
//   PURPOSE: Нормализует переводы строк и склеивает folded-строки (продолжение с пробела или таба).
//   INPUTS: { text: string - исходный ICS }
//   OUTPUTS: string[] - развёрнутые строки без завершающих переводов
//   SIDE_EFFECTS: нет
//   LINKS: parseIcs
// END_CONTRACT: unfoldLines
function unfoldLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines: string[] = []
  for (const line of normalized.split('\n')) {
    if (line.length > 0 && (line[0] === ' ' || line[0] === '\t') && lines.length > 0) {
      lines[lines.length - 1] += line.slice(1)
    } else {
      lines.push(line)
    }
  }
  return lines
}
// END_METHOD_unfoldLines

// START_METHOD_collectEventBlocks
// START_CONTRACT: collectEventBlocks
//   PURPOSE: Идёт по стеку компонентов и собирает свойства только на верхнем уровне VEVENT (VALARM игнорируется).
//   INPUTS: { lines: string[] - развёрнутые строки ICS }
//   OUTPUTS: RawProperty[][] - свойства каждого VEVENT; незакрытый VEVENT тоже попадает в результат
//   SIDE_EFFECTS: нет
//   LINKS: parsePropertyLine, buildEvents
// END_CONTRACT: collectEventBlocks
function collectEventBlocks(lines: string[]): RawProperty[][] {
  const blocks: RawProperty[][] = []
  const stack: string[] = []
  let current: RawProperty[] | null = null
  for (const line of lines) {
    const property = parsePropertyLine(line)
    if (property === null) continue

    if (property.name === 'BEGIN') {
      const component = property.value.trim().toUpperCase()
      stack.push(component)
      if (component === 'VEVENT' && current === null) current = []
      continue
    }

    if (property.name === 'END') {
      const component = property.value.trim().toUpperCase()
      if (component === 'VEVENT' && current !== null) {
        blocks.push(current)
        current = null
      }
      const index = stack.lastIndexOf(component)
      if (index >= 0) stack.length = index
      continue
    }

    if (current !== null && stack.length > 0 && stack[stack.length - 1] === 'VEVENT') {
      current.push(property)
    }
  }
  if (current !== null) blocks.push(current)
  return blocks
}
// END_METHOD_collectEventBlocks

// START_METHOD_parsePropertyLine
// START_CONTRACT: parsePropertyLine
//   PURPOSE: Разбирает строку свойства "NAME;PARAM=VALUE:VALUE" с учётом кавычек в параметрах.
//   INPUTS: { line: string - одна развёрнутая строка ICS }
//   OUTPUTS: RawProperty | null - имя, параметры и значение; null для строк без разделителя
//   SIDE_EFFECTS: нет
//   LINKS: splitUnquoted, collectEventBlocks
// END_CONTRACT: parsePropertyLine
function parsePropertyLine(line: string): RawProperty | null {
  const colon = findUnquoted(line, ':')
  if (colon <= 0) return null
  const head = line.slice(0, colon)
  const value = line.slice(colon + 1)
  const segments = splitUnquoted(head, ';')
  const name = segments[0].trim().toUpperCase()
  if (name.length === 0) return null

  const params = new Map<string, string>()
  for (let index = 1; index < segments.length; index += 1) {
    const equals = segments[index].indexOf('=')
    if (equals <= 0) continue
    const key = segments[index].slice(0, equals).trim().toUpperCase()
    let paramValue = segments[index].slice(equals + 1).trim()
    if (paramValue.length >= 2 && paramValue.startsWith('"') && paramValue.endsWith('"')) {
      paramValue = paramValue.slice(1, -1)
    }
    params.set(key, paramValue)
  }
  return { name, params, value }
}
// END_METHOD_parsePropertyLine

// START_METHOD_findUnquoted
// START_CONTRACT: findUnquoted
//   PURPOSE: Ищет разделитель вне двойных кавычек.
//   INPUTS: { text: string; delimiter: string - один символ }
//   OUTPUTS: number - индекс разделителя или -1
//   SIDE_EFFECTS: нет
//   LINKS: parsePropertyLine
// END_CONTRACT: findUnquoted
function findUnquoted(text: string, delimiter: string): number {
  let quoted = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === '"') {
      quoted = !quoted
    } else if (char === delimiter && !quoted) {
      return index
    }
  }
  return -1
}
// END_METHOD_findUnquoted

// START_METHOD_splitUnquoted
// START_CONTRACT: splitUnquoted
//   PURPOSE: Делит строку по разделителю вне кавычек (для заголовка свойства с параметрами).
//   INPUTS: { text: string; delimiter: string - один символ }
//   OUTPUTS: string[] - сегменты
//   SIDE_EFFECTS: нет
//   LINKS: parsePropertyLine
// END_CONTRACT: splitUnquoted
function splitUnquoted(text: string, delimiter: string): string[] {
  const parts: string[] = []
  let buffer = ''
  let quoted = false
  for (const char of text) {
    if (char === '"') {
      quoted = !quoted
      buffer += char
    } else if (char === delimiter && !quoted) {
      parts.push(buffer)
      buffer = ''
    } else {
      buffer += char
    }
  }
  parts.push(buffer)
  return parts
}
// END_METHOD_splitUnquoted

// START_METHOD_buildEvents
// START_CONTRACT: buildEvents
//   PURPOSE: Превращает свойства одного VEVENT в события с учётом DTEND/DURATION-фолбэка и окна развёртывания.
//   INPUTS: { properties: RawProperty[]; blockIndex: number - позиция блока; window: ParseWindow }
//   OUTPUTS: BuiltEvent[] - события и их start в миллисекундах; пусто для некорректного VEVENT
//   SIDE_EFFECTS: нет
//   LINKS: parseIcsDate, parseRecurrence, expandWeekly
// END_CONTRACT: buildEvents
function buildEvents(properties: RawProperty[], blockIndex: number, window: ParseWindow): BuiltEvent[] {
  // START_BLOCK_BUILD_DATES
  const dtstart = firstProperty(properties, 'DTSTART')
  if (dtstart === undefined) return []
  const start = parseIcsDate(dtstart.value, dtstart.params.get('TZID'))
  if (start === null) return []

  const dtend = firstProperty(properties, 'DTEND')
  let endMs: number
  if (dtend === undefined) {
    endMs = start.getTime() + DEFAULT_DURATION_MS
  } else {
    const parsedEnd = parseIcsDate(dtend.value, dtend.params.get('TZID'))
    if (parsedEnd === null) return []
    endMs = parsedEnd.getTime()
  }
  const startMs = start.getTime()
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return []
  // END_BLOCK_BUILD_DATES

  // START_BLOCK_BUILD_FIELDS
  const summaryProperty = firstProperty(properties, 'SUMMARY')
  const summary = summaryProperty === undefined ? '' : unescapeText(summaryProperty.value).trim()
  const uid = resolveUid(properties, blockIndex, startMs)
  const categories: string[] = []
  for (const property of properties) {
    if (property.name !== 'CATEGORIES') continue
    for (const category of splitListValue(property.value)) {
      if (!categories.includes(category)) categories.push(category)
    }
  }
  const organizer = extractAddress(firstProperty(properties, 'ORGANIZER'))
  const attendees: string[] = []
  for (const property of properties) {
    if (property.name !== 'ATTENDEE') continue
    const attendee = extractAddress(property)
    if (attendee !== undefined && !attendees.includes(attendee)) attendees.push(attendee)
  }
  // END_BLOCK_BUILD_FIELDS

  // START_BLOCK_BUILD_OCCURRENCES
  const rruleProperty = firstProperty(properties, 'RRULE')
  const rruleValue = rruleProperty === undefined ? '' : rruleProperty.value.trim()
  const recurring = rruleValue.length > 0
  const rule = recurring ? parseRecurrence(rruleValue, dtstart.params.get('TZID')) : null

  const occurrences: RawInterval[] = []
  if (window.windowed && recurring && rule !== null && rule.freq === 'WEEKLY') {
    occurrences.push(...expandWeekly(startMs, endMs - startMs, rule, window.start, window.end))
  } else if (window.windowed) {
    if (startMs < window.end && endMs > window.start) occurrences.push({ start: startMs, end: endMs })
  } else {
    occurrences.push({ start: startMs, end: endMs })
  }
  // END_BLOCK_BUILD_OCCURRENCES

  // START_BLOCK_BUILD_EMIT
  return occurrences.map((occurrence, occurrenceIndex) => {
    const event: CalendarEvent = {
      uid: occurrenceIndex === 0 ? uid : `${uid}#${occurrenceIndex + 1}`,
      summary,
      start: new Date(occurrence.start).toISOString(),
      end: new Date(occurrence.end).toISOString(),
      categories: categories.slice(),
      attendees: attendees.slice(),
      recurring,
    }
    if (organizer !== undefined) event.organizer = organizer
    return { startMs: occurrence.start, event }
  })
  // END_BLOCK_BUILD_EMIT
}
// END_METHOD_buildEvents

// START_METHOD_resolveUid
// START_CONTRACT: resolveUid
//   PURPOSE: Берёт UID события или строит детерминированный заменитель для записей без UID.
//   INPUTS: { properties: RawProperty[]; blockIndex: number; startMs: number }
//   OUTPUTS: string - UID
//   SIDE_EFFECTS: нет
//   LINKS: buildEvents
// END_CONTRACT: resolveUid
function resolveUid(properties: RawProperty[], blockIndex: number, startMs: number): string {
  const property = firstProperty(properties, 'UID')
  const value = property === undefined ? '' : property.value.trim()
  return value.length > 0 ? value : `no-uid-${blockIndex + 1}-${startMs}@local`
}
// END_METHOD_resolveUid

// START_METHOD_parseIcsDate
// START_CONTRACT: parseIcsDate
//   PURPOSE: Разбирает дату ICS: YYYYMMDDTHHMMSS[Z], YYYYMMDDTHHMMSS с TZID, YYYYMMDD.
//            Floating-время без TZID и Z трактуется как UTC, чтобы результат был детерминирован.
//   INPUTS: { raw: string - значение свойства; tzid?: string - параметр TZID }
//   OUTPUTS: Date | null - момент времени; null для невалидной даты
//   SIDE_EFFECTS: нет
//   LINKS: wallClockToTimestamp, zonedWallClockToUtc
// END_CONTRACT: parseIcsDate
function parseIcsDate(raw: string, tzid?: string): Date | null {
  const value = raw.trim()
  if (value.length === 0) return null

  const dateTime = DATE_TIME_RE.exec(value)
  if (dateTime !== null) {
    const wall = wallClockToTimestamp(
      Number(dateTime[1]),
      Number(dateTime[2]),
      Number(dateTime[3]),
      Number(dateTime[4]),
      Number(dateTime[5]),
      Number(dateTime[6]),
    )
    if (wall === null) return null
    if (dateTime[7] !== undefined) return new Date(wall)
    const zone = tzid?.trim()
    if (zone !== undefined && zone.length > 0) return new Date(zonedWallClockToUtc(wall, zone))
    return new Date(wall)
  }

  const dateOnly = DATE_ONLY_RE.exec(value)
  if (dateOnly !== null) {
    const wall = wallClockToTimestamp(
      Number(dateOnly[1]),
      Number(dateOnly[2]),
      Number(dateOnly[3]),
      0,
      0,
      0,
    )
    return wall === null ? null : new Date(wall)
  }

  return null
}
// END_METHOD_parseIcsDate

// START_METHOD_wallClockToTimestamp
// START_CONTRACT: wallClockToTimestamp
//   PURPOSE: Проверяет компоненты даты и собирает UTC-таймстемп (валидация через обратное разложение Date).
//   INPUTS: { year, month, day, hour, minute, second: number }
//   OUTPUTS: number | null - миллисекунды или null для невозможной даты
//   SIDE_EFFECTS: нет
//   LINKS: parseIcsDate
// END_CONTRACT: wallClockToTimestamp
function wallClockToTimestamp(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  if (hour > 23 || minute > 59 || second > 60) return null
  const timestamp = Date.UTC(year, month - 1, day, hour, minute, second)
  const probe = new Date(timestamp)
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null
  }
  return timestamp
}
// END_METHOD_wallClockToTimestamp

// START_METHOD_zonedWallClockToUtc
// START_CONTRACT: zonedWallClockToUtc
//   PURPOSE: Переводит настенное время зоны IANA в UTC через Intl (две итерации для DST).
//   INPUTS: { wallMs: number - валидное настенное время как UTC-компоненты; tzid: string }
//   OUTPUTS: number - таймстемп UTC; при неизвестной зоне возвращает wallMs (как UTC)
//   SIDE_EFFECTS: кэширует Intl.DateTimeFormat в module-level Map
//   LINKS: zoneOffsetMs, parseIcsDate
// END_CONTRACT: zonedWallClockToUtc
function zonedWallClockToUtc(wallMs: number, tzid: string): number {
  try {
    const firstOffset = zoneOffsetMs(wallMs, tzid)
    let timestamp = wallMs - firstOffset
    const secondOffset = zoneOffsetMs(timestamp, tzid)
    if (secondOffset !== firstOffset) timestamp = wallMs - secondOffset
    return timestamp
  } catch {
    return wallMs
  }
}
// END_METHOD_zonedWallClockToUtc

const formatterCache = new Map<string, Intl.DateTimeFormat>()

// START_METHOD_zoneFormatter
// START_CONTRACT: zoneFormatter
//   PURPOSE: Отдаёт кэшированный форматтер зоны с 24-часовым циклом.
//   INPUTS: { tzid: string - зона IANA }
//   OUTPUTS: Intl.DateTimeFormat
//   SIDE_EFFECTS: пополняет formatterCache
//   LINKS: zoneOffsetMs
// END_CONTRACT: zoneFormatter
function zoneFormatter(tzid: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(tzid)
  if (cached !== undefined) return cached
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tzid,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  formatterCache.set(tzid, formatter)
  return formatter
}
// END_METHOD_zoneFormatter

// START_METHOD_zoneOffsetMs
// START_CONTRACT: zoneOffsetMs
//   PURPOSE: Считает смещение зоны в данный момент (настенное время минус UTC).
//   INPUTS: { timestamp: number; tzid: string }
//   OUTPUTS: number - смещение в миллисекундах
//   SIDE_EFFECTS: нет
//   LINKS: zoneFormatter, zonedWallClockToUtc
// END_CONTRACT: zoneOffsetMs
function zoneOffsetMs(timestamp: number, tzid: string): number {
  const parts = zoneFormatter(tzid).formatToParts(new Date(timestamp))
  let year = 0
  let month = 1
  let day = 1
  let hour = 0
  let minute = 0
  let second = 0
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value)
    else if (part.type === 'month') month = Number(part.value)
    else if (part.type === 'day') day = Number(part.value)
    else if (part.type === 'hour') hour = Number(part.value)
    else if (part.type === 'minute') minute = Number(part.value)
    else if (part.type === 'second') second = Number(part.value)
  }
  return Date.UTC(year, month - 1, day, hour, minute, second) - timestamp
}
// END_METHOD_zoneOffsetMs

// START_METHOD_parseRecurrence
// START_CONTRACT: parseRecurrence
//   PURPOSE: Разбирает RRULE в FREQ/INTERVAL/COUNT/UNTIL; неподдержанные части сохраняются в freq и не ломают разбор.
//   INPUTS: { raw: string - значение RRULE; tzid?: string - зона для UNTIL без Z }
//   OUTPUTS: RecurrenceRule | null - правило или null без FREQ
//   SIDE_EFFECTS: нет
//   LINKS: parseIcsDate, expandWeekly
// END_CONTRACT: parseRecurrence
function parseRecurrence(raw: string, tzid?: string): RecurrenceRule | null {
  const fields = new Map<string, string>()
  for (const segment of raw.split(';')) {
    const equals = segment.indexOf('=')
    if (equals <= 0) continue
    fields.set(segment.slice(0, equals).trim().toUpperCase(), segment.slice(equals + 1).trim())
  }
  const freq = fields.get('FREQ')
  if (freq === undefined || freq.length === 0) return null

  const intervalRaw = Number(fields.get('INTERVAL') ?? '1')
  const rule: RecurrenceRule = {
    freq: freq.toUpperCase(),
    interval: Number.isFinite(intervalRaw) && intervalRaw >= 1 ? Math.floor(intervalRaw) : 1,
  }

  const countRaw = fields.get('COUNT')
  if (countRaw !== undefined && /^\d+$/.test(countRaw)) {
    const count = Number(countRaw)
    if (count > 0) rule.count = count
  }

  const untilRaw = fields.get('UNTIL')
  if (untilRaw !== undefined && untilRaw.length > 0) {
    const until = parseIcsDate(untilRaw, tzid)
    if (until !== null) {
      // UNTIL с VALUE=DATE не содержит времени: считаем границей конец указанных суток.
      const dateOnly = DATE_ONLY_RE.test(untilRaw.trim())
      rule.until = dateOnly ? until.getTime() + DAY_MS - 1 : until.getTime()
    }
  }
  return rule
}
// END_METHOD_parseRecurrence

// START_METHOD_expandWeekly
// START_CONTRACT: expandWeekly
//   PURPOSE: Разворачивает WEEKLY-правило в интервалы внутри окна: COUNT считает все вхождения,
//            UNTIL включителен, вхождения до окна пропускаются, но учитываются, лимит 100.
//   INPUTS: { baseStart: number; durationMs: number; rule: RecurrenceRule; windowStart: number; windowEnd: number }
//   OUTPUTS: RawInterval[] - не более 100 интервалов по возрастанию
//   SIDE_EFFECTS: нет
//   LINKS: parseRecurrence, buildEvents
// END_CONTRACT: expandWeekly
function expandWeekly(
  baseStart: number,
  durationMs: number,
  rule: RecurrenceRule,
  windowStart: number,
  windowEnd: number,
): RawInterval[] {
  const step = 7 * DAY_MS * rule.interval
  const result: RawInterval[] = []
  let occurrence = 0
  while (result.length < MAX_OCCURRENCES && occurrence < MAX_ITERATIONS) {
    if (rule.count !== undefined && occurrence >= rule.count) break
    const start = baseStart + occurrence * step
    if (rule.until !== undefined && start > rule.until) break
    if (start >= windowEnd) break
    const end = start + durationMs
    occurrence += 1
    if (end <= windowStart) continue
    result.push({ start, end })
  }
  return result
}
// END_METHOD_expandWeekly

// START_METHOD_extractAddress
// START_CONTRACT: extractAddress
//   PURPOSE: Достаёт адрес из ORGANIZER/ATTENDEE: снимает mailto:, query, угловые скобки; фолбэк на CN.
//   INPUTS: { property: RawProperty | undefined }
//   OUTPUTS: string | undefined - адрес/CN или undefined
//   SIDE_EFFECTS: нет
//   LINKS: buildEvents
// END_CONTRACT: extractAddress
function extractAddress(property: RawProperty | undefined): string | undefined {
  if (property === undefined) return undefined
  let value = property.value.trim()
  if (/^mailto:/i.test(value)) value = value.slice('mailto:'.length)
  value = value.split('?')[0]
  value = unescapeText(value).trim()
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim()
  if (value.length > 0) return value

  const commonName = property.params.get('CN')
  if (commonName === undefined) return undefined
  const name = unescapeText(commonName).trim()
  return name.length > 0 ? name : undefined
}
// END_METHOD_extractAddress

// START_METHOD_splitListValue
// START_CONTRACT: splitListValue
//   PURPOSE: Делит TEXT-список (CATEGORIES) по неэкранированным запятым и снимает экранирование.
//   INPUTS: { value: string }
//   OUTPUTS: string[] - непустые значения в исходном порядке
//   SIDE_EFFECTS: нет
//   LINKS: unescapeText, buildEvents
// END_CONTRACT: splitListValue
function splitListValue(value: string): string[] {
  const parts: string[] = []
  let buffer = ''
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (char === '\\' && index + 1 < value.length) {
      buffer += char + value[index + 1]
      index += 1
    } else if (char === ',') {
      parts.push(buffer)
      buffer = ''
    } else {
      buffer += char
    }
  }
  parts.push(buffer)
  return parts.map((part) => unescapeText(part).trim()).filter((part) => part.length > 0)
}
// END_METHOD_splitListValue

// START_METHOD_unescapeText
// START_CONTRACT: unescapeText
//   PURPOSE: Снимает экранирование TEXT по RFC 5545: \\, \;, \,, \n, \N.
//   INPUTS: { value: string }
//   OUTPUTS: string
//   SIDE_EFFECTS: нет
//   LINKS: splitListValue, extractAddress, buildEvents
// END_CONTRACT: unescapeText
function unescapeText(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_match, escaped: string) => {
    if (escaped === 'n' || escaped === 'N') return '\n'
    return escaped
  })
}
// END_METHOD_unescapeText

// START_METHOD_firstProperty
// START_CONTRACT: firstProperty
//   PURPOSE: Находит первое свойство с заданным именем.
//   INPUTS: { properties: RawProperty[]; name: string - имя в верхнем регистре }
//   OUTPUTS: RawProperty | undefined
//   SIDE_EFFECTS: нет
//   LINKS: buildEvents
// END_CONTRACT: firstProperty
function firstProperty(properties: RawProperty[], name: string): RawProperty | undefined {
  return properties.find((property) => property.name === name)
}
// END_METHOD_firstProperty

// START_METHOD_toTimestamp
// START_CONTRACT: toTimestamp
//   PURPOSE: Приводит Date или ISO-строку к миллисекундам.
//   INPUTS: { value: string | Date }
//   OUTPUTS: number | null - null для невалидной даты
//   SIDE_EFFECTS: нет
//   LINKS: busyIntervals, overlaps
// END_CONTRACT: toTimestamp
function toTimestamp(value: string | Date): number | null {
  const timestamp = value instanceof Date ? value.getTime() : Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : null
}
// END_METHOD_toTimestamp

// START_METHOD_windowBound
// START_CONTRACT: windowBound
//   PURPOSE: Достаёт границу окна развёртывания с фолбэком для отсутствующей/битой даты.
//   INPUTS: { value: Date | undefined; fallback: number }
//   OUTPUTS: number
//   SIDE_EFFECTS: нет
//   LINKS: parseIcs
// END_CONTRACT: windowBound
function windowBound(value: Date | undefined, fallback: number): number {
  if (value === undefined) return fallback
  const timestamp = value.getTime()
  return Number.isFinite(timestamp) ? timestamp : fallback
}
// END_METHOD_windowBound

// START_CHANGE_SUMMARY
//   LAST_CHANGE: [v1.0.0 - первичная реализация: разбор VEVENT, TZID через Intl, WEEKLY-развёртывание,
//                 busyIntervals и overlaps; внешних зависимостей нет.]
// END_CHANGE_SUMMARY
