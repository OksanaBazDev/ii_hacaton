// FILE: workplace/src/connectors/yandex.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Штатный коннектор Яндекс.Почты (IMAP/SMTP) и Яндекс.Календаря (CalDAV).
//   SCOPE: типизированные listMail/sendMail/listCalendar/createEvent/updateEvent/deleteEvent/checkYandex
//          поверх python-моста vendor/yandex_bridge; проверка env и ошибки без секретов.
//   DEPENDS: node:child_process, node:path, vendor/yandex_bridge/cli.py, Python 3.10+
//   LINKS: docs/yandex.md, scripts/yandex-check.ts, tests/unit/yandex.test.ts
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   YandexError - ошибка с машинным кодом и подсказкой
//   describeYandexConfig - безопасный снимок настроек (без пароля)
//   assertYandexConfigured - быстрая проверка YANDEX_EMAIL/YANDEX_APP_PASSWORD
//   listMail - последние N писем (uid/from/subject/date/preview/body/message-id)
//   sendMail - отправка UTF-8 письма через 465 SSL с fallback на 587 STARTTLS
//   listCalendar - события за диапазон
//   createEvent / updateEvent / deleteEvent - запись в CalDAV
//   checkYandex - проверка IMAP, SMTP и CalDAV без вывода секретов
//   parseEnvelope - разбор JSON-конверта моста (экспорт для тестов)
// END_MODULE_MAP

import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const YANDEX_BRIDGE_PATH = join(here, '..', '..', 'vendor', 'yandex_bridge', 'cli.py')

const DEFAULT_TIMEOUT_MS = 45_000
const MAX_BUFFER = 32 * 1024 * 1024

// START_CLASS_YandexError
// START_CONTRACT: YandexError
//   PURPOSE: Единая ошибка коннектора: код из моста, сообщение и подсказка.
//   INPUTS: { code: string - машинный код; message: string; hint?: string }
//   OUTPUTS: { YandexError }
//   SIDE_EFFECTS: нет
// END_CONTRACT: YandexError
export class YandexError extends Error {
  readonly code: string
  readonly hint?: string

  constructor(code: string, message: string, hint?: string) {
    super(message)
    this.name = 'YandexError'
    this.code = code
    this.hint = hint
  }
}
// END_CLASS_YandexError

export interface YandexConfigView {
  email: string | null
  maskedEmail: string | null
  hasPassword: boolean
  hasSeparateCalendarPassword: boolean
  imapHost: string
  imapPort: number
  smtpHost: string
  smtpPort: number
  caldavUrl: string
  python: string
  bridge: string
}

export interface YandexMailMessage {
  uid: number
  messageId: string | null
  from: string
  fromName: string
  fromEmail: string
  to: string[]
  cc: string[]
  subject: string
  date: string | null
  preview: string
  body: string
  bodyOmitted: boolean
  bodyTruncated: boolean
  size: number
  flags: string[]
  folder: string
}

export interface ListMailOptions {
  limit?: number
  folder?: string
  unread?: boolean
  previewChars?: number
  bodyChars?: number
  maxBytes?: number
  timeoutMs?: number
}

export interface SendMailInput {
  to: string | string[]
  subject: string
  body: string
  cc?: string | string[]
  bcc?: string | string[]
  html?: boolean
  replyTo?: string
  inReplyTo?: string
  attachments?: { filename: string; contentBase64: string; contentType?: string }[]
  timeoutMs?: number
}

export interface SendMailResult {
  ok: true
  messageId: string
  accepted: string[]
  rejected: string[]
  transport: string
  attempts: { transport: string; error: string }[]
  from: string
}

export interface YandexCalendarEvent {
  uid: string
  summary: string
  description: string
  location: string
  status: string | null
  organizer: string | null
  attendees: string[]
  start: string
  end: string
  allDay: boolean
  timezone: string | null
  floating: boolean
  timezoneResolved: boolean
  recurring: boolean
  rrule: string | null
  recurrenceId: string | null
  sequence: number
  calendar: string
  href: string
  etag: string | null
}

export interface ListCalendarOptions {
  from: string
  to: string
  calendar?: string
  limit?: number
  timeoutMs?: number
}

export interface CalendarListResult {
  from: string
  to: string
  calendars: string[]
  events: YandexCalendarEvent[]
  truncated: boolean
  warnings: string[]
}

export interface CreateEventInput {
  summary: string
  start: string
  end: string
  description?: string
  location?: string
  allDay?: boolean
  timezone?: string
  calendar?: string
  uid?: string
  sequence?: number
  timeoutMs?: number
}

export interface UpdateEventInput extends CreateEventInput {
  uid?: string
  href?: string
}

export interface DeleteEventInput {
  uid?: string
  href?: string
  calendar?: string
  timeoutMs?: number
}

export interface EventWriteResult {
  uid: string
  href: string
  etag: string | null
  calendar: string
  sequence: number
}

export interface DeleteEventResult {
  ok: true
  uid: string
  href: string
}

export type YandexCheckSection = {
  ok: boolean
  detail?: string
  code?: string
  message?: string
  hint?: string
} & Record<string, unknown>

export interface CheckOptions {
  timeoutMs?: number
}

export interface YandexCheckReport {
  ok: boolean
  email: string
  imap: YandexCheckSection
  smtp: YandexCheckSection
  caldav: YandexCheckSection
  timeoutSeconds: number
}

export interface BridgeErrorPayload {
  code: string
  message: string
  hint?: string
}

export type BridgeEnvelope<T> = { ok: true; data: T } | { ok: false; error: BridgeErrorPayload }

// START_BLOCK_CONFIG
// START_METHOD_pythonExecutable
// START_CONTRACT: pythonExecutable
//   PURPOSE: Выбирает интерпретатор Python: YANDEX_PYTHON, иначе python на Windows и python3 на *nix.
//   INPUTS: { env: NodeJS.ProcessEnv - источник }
//   OUTPUTS: { string - команда }
//   SIDE_EFFECTS: нет
// END_CONTRACT: pythonExecutable
export function pythonExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.YANDEX_PYTHON?.trim()
  if (configured) return configured
  return process.platform === 'win32' ? 'python' : 'python3'
}
// END_METHOD_pythonExecutable

function normalizePassword(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, '')
}

export function maskEmail(email: string | null | undefined): string {
  if (!email || !email.includes('@')) return '***'
  const [local, domain] = email.split('@')
  return `${local.slice(0, 1)}***@${domain}`
}

// START_METHOD_describeYandexConfig
// START_CONTRACT: describeYandexConfig
//   PURPOSE: Безопасно описывает настройки коннектора (пароль только как факт наличия).
//   INPUTS: { env: NodeJS.ProcessEnv }
//   OUTPUTS: { YandexConfigView }
//   SIDE_EFFECTS: нет
// END_CONTRACT: describeYandexConfig
export function describeYandexConfig(env: NodeJS.ProcessEnv = process.env): YandexConfigView {
  const email = env.YANDEX_EMAIL?.trim() || null
  const password = normalizePassword(env.YANDEX_APP_PASSWORD)
  const calendarPassword = normalizePassword(env.YANDEX_CALDAV_PASSWORD)
  const imapPort = Number.parseInt(env.YANDEX_IMAP_PORT ?? '', 10)
  const smtpPort = Number.parseInt(env.YANDEX_SMTP_PORT ?? '', 10)
  const caldavUrl = (env.YANDEX_CALDAV_URL?.trim() || 'https://caldav.yandex.ru/').replace(/\/+$/, '') + '/'
  return {
    email,
    maskedEmail: email ? maskEmail(email) : null,
    hasPassword: password.length > 0,
    hasSeparateCalendarPassword: calendarPassword.length > 0,
    imapHost: env.YANDEX_IMAP_HOST?.trim() || 'imap.yandex.ru',
    imapPort: Number.isFinite(imapPort) && imapPort > 0 ? imapPort : 993,
    smtpHost: env.YANDEX_SMTP_HOST?.trim() || 'smtp.yandex.ru',
    smtpPort: Number.isFinite(smtpPort) && smtpPort > 0 ? smtpPort : 465,
    caldavUrl,
    python: pythonExecutable(env),
    bridge: YANDEX_BRIDGE_PATH,
  }
}
// END_METHOD_describeYandexConfig

// START_METHOD_assertYandexConfigured
// START_CONTRACT: assertYandexConfigured
//   PURPOSE: Быстро падает с понятным кодом, если креды не заданы (пароль в текст не попадает).
//   INPUTS: { env: NodeJS.ProcessEnv }
//   OUTPUTS: { YandexConfigView }
//   SIDE_EFFECTS: нет
// END_CONTRACT: assertYandexConfigured
export function assertYandexConfigured(env: NodeJS.ProcessEnv = process.env): YandexConfigView {
  const view = describeYandexConfig(env)
  const missing: string[] = []
  if (!view.email) missing.push('YANDEX_EMAIL')
  if (!view.hasPassword) missing.push('YANDEX_APP_PASSWORD')
  if (missing.length > 0) {
    throw new YandexError(
      'config_missing',
      `не заданы переменные окружения: ${missing.join(', ')}`,
      'нужен полный адрес и пароль приложения; как получить — docs/yandex.md',
    )
  }
  if (!view.email!.includes('@') || view.email!.startsWith('@') || view.email!.endsWith('@')) {
    throw new YandexError(
      'config_invalid',
      'YANDEX_EMAIL должен быть полным адресом вида user@yandex.ru',
      'логин IMAP/SMTP/CalDAV у Яндекса — полный адрес почты',
    )
  }
  return view
}
// END_METHOD_assertYandexConfigured

export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let result = text
  for (const name of ['YANDEX_APP_PASSWORD', 'YANDEX_CALDAV_PASSWORD']) {
    const secret = normalizePassword(env[name])
    if (secret.length >= 4) result = result.split(secret).join('***')
  }
  return result
}
// END_BLOCK_CONFIG

// START_BLOCK_BRIDGE
function textOf(value: string | Buffer | undefined): string {
  if (typeof value === 'string') return value
  if (value) return value.toString('utf8')
  return ''
}

// START_METHOD_parseEnvelope
// START_CONTRACT: parseEnvelope
//   PURPOSE: Разбирает JSON-конверт моста; допускает диагностические строки перед ним.
//   INPUTS: { stdout: string }
//   OUTPUTS: { BridgeEnvelope<T> }
//   SIDE_EFFECTS: нет
//   LINKS: runBridge, tests/unit/yandex.test.ts
// END_CONTRACT: parseEnvelope
export function parseEnvelope<T>(stdout: string): BridgeEnvelope<T> {
  const text = stdout.trim()
  if (!text) throw new YandexError('bridge_empty', 'python-мост не вернул ответ')
  const candidates = [text, ...text.split(/\r?\n/).reverse()]
  for (const candidate of candidates) {
    const line = candidate.trim()
    if (!line.startsWith('{')) continue
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
        return parsed as BridgeEnvelope<T>
      }
    } catch {
      // не JSON — пробуем следующую строку
    }
  }
  throw new YandexError(
    'bridge_invalid_json',
    `не разобрать ответ моста: ${text.slice(0, 300)}`,
    'запустите python vendor/yandex_bridge/cli.py check с YANDEX_DEBUG=1',
  )
}
// END_METHOD_parseEnvelope

function toYandexError(payload: BridgeErrorPayload): YandexError {
  return new YandexError(payload.code || 'bridge_error', payload.message || 'неизвестная ошибка', payload.hint)
}

function bridgeFailure(error: unknown, timeoutMs: number, python: string): YandexError {
  const failure = error as {
    stdout?: string | Buffer
    stderr?: string | Buffer
    code?: string | number
    killed?: boolean
    message?: string
  }
  const stdout = textOf(failure.stdout)
  if (stdout.trim()) {
    try {
      const envelope = parseEnvelope<unknown>(stdout)
      if (!envelope.ok) return toYandexError(envelope.error)
    } catch {
      // упадём в общую ошибку ниже
    }
  }
  if (failure.code === 'ETIMEDOUT' || failure.killed === true) {
    return new YandexError('timeout', `python-мост не ответил за ${timeoutMs} мс`, 'проверьте сеть и YANDEX_TIMEOUT')
  }
  if (failure.code === 'ENOENT') {
    return new YandexError(
      'python_missing',
      `не найден Python (${python})`,
      'установите Python 3.10+ или задайте YANDEX_PYTHON',
    )
  }
  const stderr = redactSecrets(textOf(failure.stderr).trim() || failure.message || 'без вывода')
  return new YandexError('bridge_failed', `python-мост упал: ${stderr.slice(0, 600)}`)
}

function socketTimeoutSeconds(timeoutMs: number): number {
  return Math.max(5, Math.round(timeoutMs / 1000) - 5)
}

// START_METHOD_runBridge
// START_CONTRACT: runBridge
//   PURPOSE: Запускает python-мост через execFileSync с JSON в stdin и таймаутом.
//   INPUTS: { command: string; payload: Record<string, unknown>; timeoutMs?: number }
//   OUTPUTS: { T - data из конверта }
//   SIDE_EFFECTS: дочерний процесс Python, сетевые операции команды
// END_CONTRACT: runBridge
export function runBridge<T>(
  command: string,
  payload: Record<string, unknown> = {},
  options: { timeoutMs?: number } = {},
): T {
  const python = pythonExecutable()
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
  }
  let stdout: string
  try {
    stdout = execFileSync(python, [YANDEX_BRIDGE_PATH, command, '--stdin-json'], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: timeoutMs + 5_000,
      maxBuffer: MAX_BUFFER,
      env,
      windowsHide: true,
    })
  } catch (error) {
    throw bridgeFailure(error, timeoutMs, python)
  }
  const envelope = parseEnvelope<T>(stdout)
  if (!envelope.ok) throw toYandexError(envelope.error)
  return envelope.data
}
// END_METHOD_runBridge
// END_BLOCK_BRIDGE

// START_BLOCK_MAIL
// START_METHOD_listMail
// START_CONTRACT: listMail
//   PURPOSE: Последние N писем папки: uid, from, subject, date, preview, body, messageId.
//   INPUTS: { options: ListMailOptions }
//   OUTPUTS: { YandexMailMessage[] }
//   SIDE_EFFECTS: IMAP-сессия к imap.yandex.ru (readonly, письма не помечаются прочитанными)
// END_CONTRACT: listMail
export function listMail(options: ListMailOptions = {}): YandexMailMessage[] {
  assertYandexConfigured()
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const data = runBridge<{ messages: YandexMailMessage[] }>(
    'mail-list',
    {
      limit: options.limit,
      folder: options.folder,
      unread: options.unread,
      previewChars: options.previewChars,
      bodyChars: options.bodyChars,
      maxBytes: options.maxBytes,
      timeout: socketTimeoutSeconds(timeoutMs),
    },
    { timeoutMs },
  )
  return data.messages
}
// END_METHOD_listMail

// START_METHOD_sendMail
// START_CONTRACT: sendMail
//   PURPOSE: Отправляет UTF-8 письмо; транспорт 465 SSL с fallback на 587 STARTTLS.
//   INPUTS: { input: SendMailInput }
//   OUTPUTS: { SendMailResult }
//   SIDE_EFFECTS: отправка письма через smtp.yandex.ru
// END_CONTRACT: sendMail
export function sendMail(input: SendMailInput): SendMailResult {
  assertYandexConfigured()
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return runBridge<SendMailResult>(
    'mail-send',
    {
      to: input.to,
      subject: input.subject,
      body: input.body,
      cc: input.cc,
      bcc: input.bcc,
      html: input.html,
      replyTo: input.replyTo,
      inReplyTo: input.inReplyTo,
      attachments: input.attachments,
      timeout: socketTimeoutSeconds(timeoutMs),
    },
    { timeoutMs },
  )
}
// END_METHOD_sendMail
// END_BLOCK_MAIL

// START_BLOCK_CALENDAR
// START_METHOD_listCalendar
// START_CONTRACT: listCalendar
//   PURPOSE: Список событий за диапазон; повторяющиеся помечаются recurring и не разворачиваются.
//   INPUTS: { options: ListCalendarOptions }
//   OUTPUTS: { CalendarListResult }
//   SIDE_EFFECTS: CalDAV REPORT/PROPFIND к caldav.yandex.ru
// END_CONTRACT: listCalendar
export function listCalendar(options: ListCalendarOptions): CalendarListResult {
  assertYandexConfigured()
  if (!options?.from || !options?.to) {
    throw new YandexError('invalid_input', 'listCalendar: нужны from и to (ISO 8601)')
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return runBridge<CalendarListResult>(
    'cal-list',
    {
      from: options.from,
      to: options.to,
      calendar: options.calendar,
      limit: options.limit,
      timeout: socketTimeoutSeconds(timeoutMs),
    },
    { timeoutMs },
  )
}
// END_METHOD_listCalendar

function eventPayload(input: CreateEventInput | UpdateEventInput): Record<string, unknown> {
  return {
    summary: input.summary,
    start: input.start,
    end: input.end,
    description: input.description,
    location: input.location,
    allDay: input.allDay,
    timezone: input.timezone,
    calendar: input.calendar,
    uid: input.uid,
    sequence: input.sequence,
  }
}

// START_METHOD_createEvent
// START_CONTRACT: createEvent
//   PURPOSE: Создаёт событие (SUMMARY, DTSTART, DTEND, DESCRIPTION, LOCATION) через CalDAV PUT.
//   INPUTS: { input: CreateEventInput }
//   OUTPUTS: { EventWriteResult }
//   SIDE_EFFECTS: создаёт событие в Яндекс.Календаре
// END_CONTRACT: createEvent
export function createEvent(input: CreateEventInput): EventWriteResult {
  assertYandexConfigured()
  if (!input?.summary || !input?.start || !input?.end) {
    throw new YandexError('invalid_input', 'createEvent: нужны summary, start и end')
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return runBridge<EventWriteResult>(
    'cal-create',
    { ...eventPayload(input), timeout: socketTimeoutSeconds(timeoutMs) },
    { timeoutMs },
  )
}
// END_METHOD_createEvent

// START_METHOD_updateEvent
// START_CONTRACT: updateEvent
//   PURPOSE: Полностью заменяет событие по uid/href, увеличивая SEQUENCE.
//   INPUTS: { input: UpdateEventInput }
//   OUTPUTS: { EventWriteResult }
//   SIDE_EFFECTS: изменяет событие в Яндекс.Календаре
// END_CONTRACT: updateEvent
export function updateEvent(input: UpdateEventInput): EventWriteResult {
  assertYandexConfigured()
  if (!input?.uid && !input?.href) {
    throw new YandexError('invalid_input', 'updateEvent: нужен uid или href существующего события')
  }
  if (!input.summary || !input.start || !input.end) {
    throw new YandexError('invalid_input', 'updateEvent: нужны summary, start и end')
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return runBridge<EventWriteResult>(
    'cal-update',
    {
      ...eventPayload(input),
      uid: input.uid,
      href: input.href,
      timeout: socketTimeoutSeconds(timeoutMs),
    },
    { timeoutMs },
  )
}
// END_METHOD_updateEvent

// START_METHOD_deleteEvent
// START_CONTRACT: deleteEvent
//   PURPOSE: Удаляет событие по uid или href.
//   INPUTS: { input: DeleteEventInput }
//   OUTPUTS: { DeleteEventResult }
//   SIDE_EFFECTS: удаляет событие из Яндекс.Календаря
// END_CONTRACT: deleteEvent
export function deleteEvent(input: DeleteEventInput): DeleteEventResult {
  assertYandexConfigured()
  if (!input?.uid && !input?.href) {
    throw new YandexError('invalid_input', 'deleteEvent: нужен uid или href')
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return runBridge<DeleteEventResult>(
    'cal-delete',
    {
      uid: input.uid,
      href: input.href,
      calendar: input.calendar,
      timeout: socketTimeoutSeconds(timeoutMs),
    },
    { timeoutMs },
  )
}
// END_METHOD_deleteEvent
// END_BLOCK_CALENDAR

// START_METHOD_checkYandex
// START_CONTRACT: checkYandex
//   PURPOSE: Проверяет IMAP, SMTP и CalDAV; возвращает статусы без паролей.
//   INPUTS: { options?: CheckOptions }
//   OUTPUTS: { YandexCheckReport }
//   SIDE_EFFECTS: сетевые проверки трёх контуров
//   LINKS: scripts/yandex-check.ts
// END_CONTRACT: checkYandex
export function checkYandex(options: CheckOptions = {}): YandexCheckReport {
  assertYandexConfigured()
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return runBridge<YandexCheckReport>(
    'check',
    { timeout: socketTimeoutSeconds(timeoutMs) },
    { timeoutMs: timeoutMs * 3 + 10_000 },
  )
}
// END_METHOD_checkYandex
