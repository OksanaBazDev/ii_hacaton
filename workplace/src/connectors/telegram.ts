// FILE: workplace/src/connectors/telegram.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Минимальный клиент Telegram Bot API на глобальном fetch, без внешних зависимостей.
//   SCOPE: POST JSON на /bot<token>/<method>; методы sendMessage, editMessageText, answerCallbackQuery,
//          getUpdates, getMe; ретраи на 429/5xx; таймаут через AbortSignal; маскировка токена в ошибках.
//   DEPENDS: node:timers/promises (пауза между попытками); глобальные fetch/AbortSignal (Node >= 18).
//   LINKS: workplace/src/connectors.ts (реестр коннекторов), tests/contract/telegram.test.ts
//   ROLE: RUNTIME
//   MAP_MODE: EXPORTS
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   TelegramApiError - ошибка вызова Bot API: method/status/errorCode/description/attempts, без токена
//   maskToken - маска токена для логов и ошибок: "<botId>:***"
//   TelegramClient - клиент Bot API: 5 методов поверх POST JSON с ретраями и таймаутом
// END_MODULE_MAP
//
// START_CHANGE_SUMMARY
//   LAST_CHANGE: 1.0.0 - первый контрактный клиент Bot API + контрактные тесты на локальном мок-сервере.
// END_CHANGE_SUMMARY

import { setTimeout as delay } from 'node:timers/promises'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

const DEFAULT_BASE_URL = 'https://api.telegram.org'
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_RETRIES = 2
// База экспоненциальной паузы между попытками; потолок — чтобы не висеть минутами.
const BASE_RETRY_DELAY_MS = 200
const MAX_RETRY_DELAY_MS = 30_000
const ERROR_SNIPPET_LIMIT = 300

export interface TelegramClientOptions {
  token: string
  baseUrl?: string
  timeoutMs?: number
  retries?: number
}

export interface TelegramMessageOptions {
  parseMode?: 'HTML' | 'Markdown'
  replyMarkup?: unknown
  disableNotification?: boolean
}

export interface TelegramUpdate {
  update_id: number
  message?: any
  callback_query?: any
}

export interface TelegramUser {
  id: number
  username?: string
  is_bot?: boolean
  first_name?: string
}

export interface TelegramMessageRef {
  message_id: number
}

export interface TelegramApiErrorInput {
  method: string
  endpoint: string
  status: number
  errorCode?: number | null
  description: string
  attempts?: number
}

interface TelegramEnvelope {
  ok: boolean
  result?: unknown
  error_code?: number
  description?: string
  parameters?: { retry_after?: number }
}

// START_METHOD_maskToken
// START_CONTRACT: maskToken
//   PURPOSE: Заменяет секретную часть токена, оставляя только числовой bot id для корреляции.
//   INPUTS: { token: string - токен вида "<botId>:<secret>" }
//   OUTPUTS: { string - "<botId>:***"; "***" или "<empty>" для вырожденных случаев }
//   SIDE_EFFECTS: нет
//   LINKS: TelegramClient.redact, TelegramApiError
// END_CONTRACT: maskToken
export function maskToken(token: string): string {
  const value = typeof token === 'string' ? token : ''
  if (!value) return '<empty>'
  const separator = value.indexOf(':')
  if (separator > 0) return `${value.slice(0, separator)}:***`
  return value.length <= 4 ? '***' : `${value.slice(0, 2)}***`
}
// END_METHOD_maskToken

// START_METHOD_parseEnvelope
// START_CONTRACT: parseEnvelope
//   PURPOSE: Разбирает тело ответа Bot API, не падая на не-JSON.
//   INPUTS: { raw: string - тело ответа }
//   OUTPUTS: { TelegramEnvelope | null - конверт или null }
//   SIDE_EFFECTS: нет
//   LINKS: TelegramClient.call
// END_CONTRACT: parseEnvelope
function parseEnvelope(raw: string): TelegramEnvelope | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? (parsed as TelegramEnvelope) : null
  } catch {
    return null
  }
}
// END_METHOD_parseEnvelope

// START_CLASS_TelegramApiError
// START_CONTRACT: TelegramApiError
//   PURPOSE: Единая ошибка Bot API; текст собирается только из маскированных данных.
//   INPUTS: { input: TelegramApiErrorInput - метод, маскированный endpoint, статус, код, описание, число попыток }
//   OUTPUTS: { TelegramApiError - Error с полями method/status/errorCode/description/attempts }
//   SIDE_EFFECTS: нет
//   LINKS: TelegramClient.call, maskToken
// END_CONTRACT: TelegramApiError
export class TelegramApiError extends Error {
  readonly method: string
  readonly endpoint: string
  readonly status: number
  readonly errorCode: number | null
  readonly description: string
  readonly attempts: number

  constructor(input: TelegramApiErrorInput) {
    const statusPart = input.status > 0 ? `HTTP ${input.status}` : 'нет ответа'
    const codePart = input.errorCode ? ` error_code ${input.errorCode}` : ''
    const attemptsPart = (input.attempts ?? 1) > 1 ? ` [попыток: ${input.attempts}]` : ''
    super(`telegram ${input.method} (${input.endpoint}): ${statusPart}${codePart} — ${input.description}${attemptsPart}`)
    this.name = 'TelegramApiError'
    this.method = input.method
    this.endpoint = input.endpoint
    this.status = input.status
    this.errorCode = input.errorCode ?? null
    this.description = input.description
    this.attempts = input.attempts ?? 1
  }
}
// END_CLASS_TelegramApiError

// START_CLASS_TelegramClient
// START_CONTRACT: TelegramClient
//   PURPOSE: Вызовы Telegram Bot API поверх POST JSON с ретраями (429/5xx), таймаутом и скрытием токена.
//   INPUTS: { opts: TelegramClientOptions - token, baseUrl, timeoutMs, retries }
//   OUTPUTS: { TelegramClient - экземпляр клиента }
//   SIDE_EFFECTS: HTTP-запросы к Bot API (в тестах — к локальному мок-серверу)
//   LINKS: TelegramApiError, maskToken, tests/contract/telegram.test.ts
// END_CONTRACT: TelegramClient
export class TelegramClient {
  private readonly token: string
  private readonly baseUrl: string
  private readonly timeoutMs: number
  private readonly retries: number
  private readonly maskedToken: string

  // START_METHOD_constructor
  // START_CONTRACT: constructor
  //   PURPOSE: Нормализует настройки клиента и валидирует токен до первого запроса.
  //   INPUTS: { opts: TelegramClientOptions - token обязателен; baseUrl/timeoutMs/retries с дефолтами }
  //   OUTPUTS: { TelegramClient }
  //   SIDE_EFFECTS: нет (сеть не трогается)
  //   LINKS: TelegramClientOptions
  // END_CONTRACT: constructor
  constructor(opts: TelegramClientOptions) {
    const rawToken = typeof opts?.token === 'string' ? opts.token.trim() : ''
    if (!rawToken) throw new Error('telegram: пустой token')

    this.token = rawToken
    this.maskedToken = maskToken(rawToken)
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')

    const timeoutMs = Number(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS

    const retries = Number(opts.retries ?? DEFAULT_RETRIES)
    this.retries = Number.isFinite(retries) && retries >= 0 ? Math.floor(retries) : DEFAULT_RETRIES
  }
  // END_METHOD_constructor

  // START_METHOD_sendMessage
  // START_CONTRACT: sendMessage
  //   PURPOSE: Отправляет текстовое сообщение в чат через Bot API.
  //   INPUTS: { chatId: string|number, text: string, opts?: TelegramMessageOptions - parseMode, replyMarkup, disableNotification }
  //   OUTPUTS: { Promise<{ message_id: number }> }
  //   SIDE_EFFECTS: POST /bot<token>/sendMessage
  //   LINKS: TelegramClient.call
  // END_CONTRACT: sendMessage
  async sendDocumentBuffer(
    chatId: string | number,
    data: Buffer,
    filename: string,
    opts: { caption?: string; replyMarkup?: unknown; parseMode?: string } = {},
  ): Promise<{ message_id: number }> {
    const url = `${this.baseUrl}/bot${this.token}/sendDocument`
    const args = ['-sS', '--max-time', '120', '-X', 'POST', '-F', `chat_id=${chatId}`, '-F', `document=@-;filename=${filename}`]
    if (opts.caption) args.push('--form-string', `caption=${opts.caption}`)
    if (opts.replyMarkup !== undefined) args.push('--form-string', `reply_markup=${JSON.stringify(opts.replyMarkup)}`)
    if (opts.parseMode) args.push('-F', `parse_mode=${opts.parseMode}`)
    const proxy = process.env.TELEGRAM_CURL_PROXY
    if (proxy) args.push('--proxy', proxy)
    args.push(url)
    const out = execFileSync('curl', args, { input: data, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })
    const envelope = JSON.parse(out) as { ok?: boolean; result?: { message_id?: number }; description?: string }
    if (!envelope.ok || typeof envelope.result?.message_id !== 'number') {
      throw new Error(`telegram sendDocumentBuffer: ${envelope.description ?? out.slice(0, 200)}`)
    }
    return { message_id: envelope.result.message_id }
  }

  async sendDocument(
    chatId: string | number,
    filePath: string,
    opts: { caption?: string; replyMarkup?: unknown; parseMode?: string } = {},
  ): Promise<{ message_id: number }> {
    const url = `${this.baseUrl}/bot${this.token}/sendDocument`
    const args = ['-sS', '--max-time', '120', '-X', 'POST', '-F', `chat_id=${chatId}`, '-F', `document=@${filePath}`]
    if (opts.caption) args.push('--form-string', `caption=${opts.caption}`)
    if (opts.replyMarkup !== undefined) args.push('--form-string', `reply_markup=${JSON.stringify(opts.replyMarkup)}`)
    if (opts.parseMode) args.push('-F', `parse_mode=${opts.parseMode}`)
    const proxy = process.env.TELEGRAM_CURL_PROXY
    if (proxy) args.push('--proxy', proxy)
    args.push(url)
    const out = execFileSync('curl', args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })
    const envelope = JSON.parse(out) as { ok?: boolean; result?: { message_id?: number }; description?: string }
    if (!envelope.ok || typeof envelope.result?.message_id !== 'number') {
      throw new Error(`telegram sendDocument: ${envelope.description ?? out.slice(0, 200)}`)
    }
    return { message_id: envelope.result.message_id }
  }

  async sendMessage(
    chatId: string | number,
    text: string,
    opts: TelegramMessageOptions = {},
  ): Promise<{ message_id: number }> {
    const result = await this.call<Partial<TelegramMessageRef>>('sendMessage', {
      chat_id: chatId,
      text,
      ...(opts.parseMode ? { parse_mode: opts.parseMode } : {}),
      ...(opts.replyMarkup !== undefined ? { reply_markup: opts.replyMarkup } : {}),
      ...(opts.disableNotification !== undefined ? { disable_notification: opts.disableNotification } : {}),
    })
    if (typeof result?.message_id !== 'number') {
      throw new Error(`telegram sendMessage (/bot${this.maskedToken}/sendMessage): в ответе нет message_id`)
    }
    return { message_id: result.message_id }
  }
  // END_METHOD_sendMessage

  // START_METHOD_editMessageText
  // START_CONTRACT: editMessageText
  //   PURPOSE: Редактирует текст ранее отправленного сообщения.
  //   INPUTS: { chatId: string|number, messageId: number, text: string, opts?: TelegramMessageOptions }
  //   OUTPUTS: { Promise<boolean> - true, если Bot API подтвердил правку }
  //   SIDE_EFFECTS: POST /bot<token>/editMessageText
  //   LINKS: TelegramClient.sendMessage, TelegramClient.call
  // END_CONTRACT: editMessageText
  async editMessageText(
    chatId: string | number,
    messageId: number,
    text: string,
    opts: TelegramMessageOptions = {},
  ): Promise<boolean> {
    await this.call<unknown>('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      ...(opts.parseMode ? { parse_mode: opts.parseMode } : {}),
      ...(opts.replyMarkup !== undefined ? { reply_markup: opts.replyMarkup } : {}),
      ...(opts.disableNotification !== undefined ? { disable_notification: opts.disableNotification } : {}),
    })
    return true
  }
  // END_METHOD_editMessageText

  // START_METHOD_editMessageReplyMarkup
  // START_CONTRACT: editMessageReplyMarkup
  //   PURPOSE: Меняет только inline-разметку уже отправленного сообщения, не трогая текст.
  //   INPUTS: { chatId, messageId, replyMarkup }
  //   OUTPUTS: { Promise<boolean> - true, если Bot API подтвердил правку }
  //   SIDE_EFFECTS: POST /bot<token>/editMessageReplyMarkup
  //   LINKS: src/api/telegram.ts (кнопка «Утвердить всё»)
  // END_CONTRACT: editMessageReplyMarkup
  async editMessageReplyMarkup(
    chatId: string | number,
    messageId: number,
    replyMarkup: unknown,
  ): Promise<boolean> {
    await this.call<unknown>('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: replyMarkup,
    })
    return true
  }
  // END_METHOD_editMessageReplyMarkup

  // START_METHOD_deleteMessage
  // START_CONTRACT: deleteMessage
  //   PURPOSE: Удаляет сообщение бота в чате (например, пустой тестовый дайджест).
  //   INPUTS: { chatId, messageId }
  //   OUTPUTS: { Promise<boolean> - true, если Bot API подтвердил удаление }
  //   SIDE_EFFECTS: POST /bot<token>/deleteMessage
  //   LINKS: src/api/telegram.ts (дайджесты), scripts/demo-reset.ts
  // END_CONTRACT: deleteMessage
  async deleteMessage(chatId: string | number, messageId: number): Promise<boolean> {
    await this.call<unknown>('deleteMessage', { chat_id: chatId, message_id: messageId })
    return true
  }
  // END_METHOD_deleteMessage

  // START_METHOD_answerCallbackQuery
  // START_CONTRACT: answerCallbackQuery
  //   PURPOSE: Закрывает callback-запрос (убирает «часики» у кнопки), опционально с текстом.
  //   INPUTS: { callbackQueryId: string, text?: string }
  //   OUTPUTS: { Promise<boolean> - true, если Bot API подтвердил ответ }
  //   SIDE_EFFECTS: POST /bot<token>/answerCallbackQuery
  //   LINKS: TelegramClient.call
  // END_CONTRACT: answerCallbackQuery
  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<boolean> {
    await this.call<unknown>('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {}),
    })
    return true
  }
  // END_METHOD_answerCallbackQuery

  // START_METHOD_getUpdates
  // START_CONTRACT: getUpdates
  //   PURPOSE: Забирает обновления long-poll'ом; подтверждённый offset всегда отправляется как offset + 1.
  //   INPUTS: { offset?: number - последний обработанный update_id, timeoutSec?: number - таймаут long-poll }
  //   OUTPUTS: { Promise<TelegramUpdate[]> }
  //   SIDE_EFFECTS: POST /bot<token>/getUpdates; HTTP-таймаут растягивается на timeoutSec
  //   LINKS: TelegramClient.call
  // END_CONTRACT: getUpdates
  async getUpdates(offset?: number, timeoutSec?: number): Promise<TelegramUpdate[]> {
    const payload: Record<string, unknown> = {}
    if (typeof offset === 'number') payload.offset = offset
    if (typeof timeoutSec === 'number') payload.timeout = timeoutSec

    const result = await this.call<TelegramUpdate[]>(
      'getUpdates',
      payload,
      typeof timeoutSec === 'number' ? Math.max(0, timeoutSec) * 1000 : 0,
    )
    return Array.isArray(result) ? result : []
  }
  // END_METHOD_getUpdates

  // START_METHOD_getMe
  // START_CONTRACT: getMe
  //   PURPOSE: Возвращает сведения о боте (id, username) для health-check.
  //   INPUTS: нет
  //   OUTPUTS: { Promise<TelegramUser> }
  //   SIDE_EFFECTS: POST /bot<token>/getMe
  //   LINKS: TelegramClient.call
  // END_CONTRACT: getMe
  async getFile(fileId: string): Promise<{ file_id: string; file_path?: string; file_size?: number }> {
    return this.call('getFile', { file_id: fileId })
  }

  async downloadFile(fileId: string, destDir: string): Promise<string> {
    const info = await this.getFile(fileId)
    if (!info.file_path) throw new Error('telegram: файл недоступен')
    const url = `${this.baseUrl}/file/bot${this.token}/${info.file_path}`
    const res = await fetch(url, { signal: AbortSignal.timeout(120_000) })
    if (!res.ok) throw new Error(`telegram: скачивание ${res.status}`)
    mkdirSync(destDir, { recursive: true })
    const target = join(destDir, `${Date.now()}-${basename(info.file_path)}`)
    writeFileSync(target, Buffer.from(await res.arrayBuffer()))
    return target
  }

  // START_METHOD_getMe
  async getMe(): Promise<TelegramUser> {
    const result = await this.call<Partial<TelegramUser>>('getMe', {})
    if (typeof result?.id !== 'number') {
      throw new Error(`telegram getMe (/bot${this.maskedToken}/getMe): в ответе нет id`)
    }
    return { id: result.id, ...(result.username ? { username: result.username } : {}) }
  }
  // END_METHOD_getMe

  // START_METHOD_call
  // START_CONTRACT: call
  //   PURPOSE: Единая точка HTTP: POST JSON, проверка ok, ретраи на 429/5xx, таймаут на попытку.
  //   INPUTS: { method: string, payload: Record<string, unknown>, extraTimeoutMs?: number }
  //   OUTPUTS: { Promise<T> - поле result из конверта Bot API }
  //   SIDE_EFFECTS: сетевые запросы и паузы между попытками
  //   LINKS: TelegramApiError, parseEnvelope, TelegramClient.retryDelay, TelegramClient.redact
  // END_CONTRACT: call
  private async call<T>(method: string, payload: Record<string, unknown>, extraTimeoutMs = 0): Promise<T> {
    const url = `${this.baseUrl}/bot${this.token}/${method}`
    const endpoint = `/bot${this.maskedToken}/${method}`
    const attempts = this.retries + 1
    const totalTimeoutMs = this.timeoutMs + Math.max(0, extraTimeoutMs)
    let lastProblem = ''

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      // START_BLOCK_SEND_ATTEMPT
      let response: Response
      try {
        const proxy = process.env.TELEGRAM_CURL_PROXY
        if (proxy) {
          const out = execFileSync('curl', [
            '-sS', '--max-time', String(Math.ceil(totalTimeoutMs / 1000)), '--proxy', proxy,
            '-X', 'POST', '-H', 'content-type: application/json',
            '--data-binary', JSON.stringify(payload), url,
            '-w', '\n%{http_code}',
          ], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })
          const cut = out.lastIndexOf('\n')
          const body = cut >= 0 ? out.slice(0, cut) : out
          const status = cut >= 0 ? Number(out.slice(cut + 1).trim()) : 0
          response = {
            ok: status >= 200 && status < 300,
            status,
            text: async () => body,
            arrayBuffer: async () => Buffer.from(body),
          } as unknown as Response
        } else {
          response = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(totalTimeoutMs),
          })
        }
      } catch (error) {
        const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        throw new TelegramApiError({
          method,
          endpoint,
          status: 0,
          errorCode: null,
          description: `сетевая ошибка или таймаут — ${this.redact(reason)}`,
          attempts: attempt,
        })
      }
      // END_BLOCK_SEND_ATTEMPT

      // START_BLOCK_CLASSIFY_RESPONSE
      const raw = await response.text()
      const envelope = parseEnvelope(raw)

      // 429 и 5xx — единственные ретраибельные ответы по контракту.
      if (response.status === 429 || response.status >= 500) {
        lastProblem = `HTTP ${response.status}`
        if (attempt < attempts) {
          await delay(this.retryDelay(attempt, envelope))
          continue
        }
        throw new TelegramApiError({
          method,
          endpoint,
          status: response.status,
          errorCode: envelope?.error_code ?? null,
          description: this.redact(this.describe(envelope, raw, response.status)),
          attempts: attempt,
        })
      }

      if (!response.ok || !envelope || envelope.ok !== true) {
        throw new TelegramApiError({
          method,
          endpoint,
          status: response.status,
          errorCode: envelope?.error_code ?? null,
          description: this.redact(this.describe(envelope, raw, response.status)),
          attempts: attempt,
        })
      }

      return envelope.result as T
      // END_BLOCK_CLASSIFY_RESPONSE
    }

    // Недостижимо при attempts >= 1, но оставляем явный терминальный отказ.
    throw new TelegramApiError({
      method,
      endpoint,
      status: 0,
      errorCode: null,
      description: `ретраи исчерпаны (${lastProblem || 'нет ответа'})`,
      attempts,
    })
  }
  // END_METHOD_call

  // START_METHOD_retryDelay
  // START_CONTRACT: retryDelay
  //   PURPOSE: Считает паузу перед следующей попыткой: retry_after из 429, иначе экспоненциальный backoff.
  //   INPUTS: { attempt: number - номер завершившейся попытки (1-based), envelope: TelegramEnvelope | null }
  //   OUTPUTS: { number - миллисекунды ожидания, не больше MAX_RETRY_DELAY_MS }
  //   SIDE_EFFECTS: нет
  //   LINKS: TelegramClient.call
  // END_CONTRACT: retryDelay
  private retryDelay(attempt: number, envelope: TelegramEnvelope | null): number {
    const retryAfter = Number(envelope?.parameters?.retry_after ?? Number.NaN)
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
      return Math.min(retryAfter * 1000, MAX_RETRY_DELAY_MS)
    }
    return Math.min(BASE_RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS)
  }
  // END_METHOD_retryDelay

  // START_METHOD_describe
  // START_CONTRACT: describe
  //   PURPOSE: Достаёт человекочитаемое описание ошибки из конверта, иначе из сырого тела.
  //   INPUTS: { envelope: TelegramEnvelope | null, raw: string, status: number }
  //   OUTPUTS: { string }
  //   SIDE_EFFECTS: нет
  //   LINKS: TelegramClient.call
  // END_CONTRACT: describe
  private describe(envelope: TelegramEnvelope | null, raw: string, status: number): string {
    if (envelope?.description) return envelope.description
    if (raw) return raw.slice(0, ERROR_SNIPPET_LIMIT)
    return `HTTP ${status}`
  }
  // END_METHOD_describe

  // START_METHOD_redact
  // START_CONTRACT: redact
  //   PURPOSE: Страховка: вырезает токен из любого текста ошибки перед сохранением в Error.
  //   INPUTS: { text: string }
  //   OUTPUTS: { string - текст с "<botId>:***" вместо токена }
  //   SIDE_EFFECTS: нет
  //   LINKS: maskToken
  // END_CONTRACT: redact
  private redact(text: string): string {
    if (!text) return ''
    const masked = this.maskedToken
    return text.split(this.token).join(masked).split(encodeURIComponent(this.token)).join(masked)
  }
  // END_METHOD_redact
}
// END_CLASS_TelegramClient
