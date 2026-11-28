// FILE: workplace/tests/contract/telegram.test.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Контрактные тесты TelegramClient на локальном мок-сервере (реальная сеть не используется).
//   SCOPE: getMe, sendMessage, getUpdates(offset), ретрай на 429, отказ ok:false без утечки токена.
//   DEPENDS: node:test, node:assert/strict, node:http, src/connectors/telegram.ts
//   LINKS: workplace/src/connectors/telegram.ts
//   ROLE: TEST
//   MAP_MODE: LOCALS
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   startMock - поднимает http-сервер на 127.0.0.1:0 и записывает все входящие запросы
//   reply - отправляет JSON-ответ канонического вида Bot API
//   TOKEN - тестовый токен, который не должен попасть в текст ошибки
// END_MODULE_MAP
//
// START_CHANGE_SUMMARY
//   LAST_CHANGE: 1.0.0 - покрыты пять веток контракта клиента + исчерпание ретраев на 5xx.
// END_CHANGE_SUMMARY

import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { TelegramApiError, TelegramClient, maskToken } from '../../src/connectors/telegram.ts'

const TOKEN = '123456789:AAH-mock-secret-token-do-not-leak'

interface RecordedRequest {
  method: string
  path: string
  body: Record<string, unknown>
  contentType: string
}

interface MockServer {
  baseUrl: string
  requests: RecordedRequest[]
  close: () => Promise<void>
}

type MockHandler = (request: RecordedRequest, response: http.ServerResponse) => void

// START_METHOD_reply
// START_CONTRACT: reply
//   PURPOSE: Отдаёт JSON-ответ с нужным статусом.
//   INPUTS: { response: http.ServerResponse, status: number, body: unknown }
//   OUTPUTS: { void }
//   SIDE_EFFECTS: завершает HTTP-ответ
//   LINKS: startMock
// END_CONTRACT: reply
function reply(response: http.ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}
// END_METHOD_reply

// START_METHOD_startMock
// START_CONTRACT: startMock
//   PURPOSE: Поднимает мок Bot API на свободном порту 127.0.0.1 и пишет журнал запросов.
//   INPUTS: { handler: MockHandler - что ответить на конкретный запрос }
//   OUTPUTS: { Promise<MockServer> - baseUrl, requests, close }
//   SIDE_EFFECTS: слушает TCP-порт до close()
//   LINKS: reply
// END_CONTRACT: startMock
async function startMock(handler: MockHandler): Promise<MockServer> {
  const requests: RecordedRequest[] = []

  const server = http.createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const raw = Buffer.concat(chunks).toString('utf8')

      let body: Record<string, unknown> = {}
      try {
        const parsed: unknown = raw ? JSON.parse(raw) : {}
        body = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
      } catch {
        body = { __raw: raw }
      }

      const recorded: RecordedRequest = {
        method: request.method ?? '',
        path: request.url ?? '',
        body,
        contentType: String(request.headers['content-type'] ?? ''),
      }
      requests.push(recorded)
      handler(recorded, response)
    })()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })

  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    async close(): Promise<void> {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      server.closeAllConnections()
      await closed
    },
  }
}
// END_METHOD_startMock

function client(mock: MockServer, retries = 0): TelegramClient {
  return new TelegramClient({ token: TOKEN, baseUrl: mock.baseUrl, timeoutMs: 2_000, retries })
}

test('getMe возвращает username', async () => {
  const mock = await startMock((request, response) => {
    if (request.path === `/bot${TOKEN}/getMe`) {
      reply(response, 200, {
        ok: true,
        result: { id: 42, is_bot: true, first_name: 'Mock', username: 'mock_bot' },
      })
      return
    }
    reply(response, 404, { ok: false, error_code: 404, description: 'Not Found' })
  })

  try {
    const me = await client(mock).getMe()
    assert.equal(me.username, 'mock_bot')
    assert.equal(me.id, 42)
    assert.equal(mock.requests.length, 1)
    assert.equal(mock.requests[0].method, 'POST')
    assert.equal(mock.requests[0].path, `/bot${TOKEN}/getMe`)
  } finally {
    await mock.close()
  }
})

test('sendMessage отправляет JSON (chat_id, text) и возвращает message_id', async () => {
  const mock = await startMock((_request, response) => {
    reply(response, 200, {
      ok: true,
      result: {
        message_id: 777,
        date: 1_700_000_000,
        chat: { id: 123, type: 'private' },
        text: 'привет',
      },
    })
  })

  try {
    const result = await client(mock).sendMessage('123', 'привет')
    assert.deepEqual(result, { message_id: 777 })
    assert.equal(mock.requests.length, 1)

    const [request] = mock.requests
    assert.equal(request.method, 'POST')
    assert.equal(request.path, `/bot${TOKEN}/sendMessage`)
    assert.ok(request.path.endsWith('/sendMessage'), `путь должен содержать метод: ${request.path}`)
    assert.match(request.contentType, /application\/json/)
    assert.deepEqual(request.body, { chat_id: '123', text: 'привет' })
  } finally {
    await mock.close()
  }
})

test('getUpdates(5) отправляет offset=6 (offset + 1)', async () => {
  const mock = await startMock((_request, response) => {
    reply(response, 200, {
      ok: true,
      result: [{ update_id: 1, message: { message_id: 10, text: 'ping' } }],
    })
  })

  try {
    const updates = await client(mock).getUpdates(5)
    assert.deepEqual(updates, [{ update_id: 1, message: { message_id: 10, text: 'ping' } }])
    assert.equal(mock.requests.length, 1)
    assert.equal(mock.requests[0].path, `/bot${TOKEN}/getUpdates`)
    assert.equal(mock.requests[0].body.offset, 5)
    assert.equal('timeout' in mock.requests[0].body, false)
  } finally {
    await mock.close()
  }
})

test('429 один раз, затем 200 — клиент повторяет и succeeds', async () => {
  let calls = 0
  const mock = await startMock((_request, response) => {
    calls += 1
    if (calls === 1) {
      reply(response, 429, { ok: false, error_code: 429, description: 'Too Many Requests' })
      return
    }
    reply(response, 200, {
      ok: true,
      result: { message_id: 1, date: 1_700_000_000, chat: { id: 1, type: 'private' } },
    })
  })

  try {
    const result = await client(mock, 2).sendMessage(1, 'retry me')
    assert.equal(result.message_id, 1)
    assert.equal(calls, 2)
    assert.equal(mock.requests.length, 2)
    assert.deepEqual(
      mock.requests.map((request) => request.path),
      [`/bot${TOKEN}/sendMessage`, `/bot${TOKEN}/sendMessage`],
    )
  } finally {
    await mock.close()
  }
})

test('ok:false бросает ошибку, но токена в тексте нет', async () => {
  const mock = await startMock((_request, response) => {
    reply(response, 400, {
      ok: false,
      error_code: 400,
      description: 'Bad Request: chat not found',
    })
  })

  try {
    await assert.rejects(client(mock).sendMessage(1, 'x'), (error: unknown) => {
      assert.ok(error instanceof TelegramApiError, `ожидали TelegramApiError, получили ${String(error)}`)
      const apiError = error as TelegramApiError

      assert.equal(apiError.status, 400)
      assert.equal(apiError.errorCode, 400)
      assert.match(apiError.message, /chat not found/)
      assert.ok(apiError.message.includes(maskToken(TOKEN)), 'маска токена должна быть в ошибке')

      const visible = [apiError.message, String(apiError), apiError.stack ?? ''].join('\n')
      assert.equal(visible.includes(TOKEN), false, 'сырой токен не должен попадать в ошибку')
      return true
    })
  } finally {
    await mock.close()
  }
})

test('5xx ретраится и после исчерпания попыток бросает ошибку', async () => {
  const mock = await startMock((_request, response) => {
    reply(response, 500, { ok: false, error_code: 500, description: 'Internal Server Error' })
  })

  try {
    await assert.rejects(client(mock, 1).sendMessage(1, 'x'), (error: unknown) => {
      assert.ok(error instanceof TelegramApiError)
      const apiError = error as TelegramApiError
      assert.equal(apiError.status, 500)
      assert.equal(apiError.attempts, 2)
      assert.match(apiError.message, /HTTP 500/)
      assert.equal(apiError.message.includes(TOKEN), false)
      return true
    })
    assert.equal(mock.requests.length, 2)
  } finally {
    await mock.close()
  }
})

test('editMessageReplyMarkup отправляет chat_id, message_id и reply_markup без текста', async () => {
  const mock = await startMock((_request, response) => {
    reply(response, 200, { ok: true, result: true })
  })

  try {
    const markup = {
      inline_keyboard: [[{ text: '✅ Утвердить всё', callback_data: 'approveall:809' }]],
    }
    const ok = await client(mock).editMessageReplyMarkup('216437112', 809, markup)
    assert.equal(ok, true)
    assert.equal(mock.requests.length, 1)

    const [request] = mock.requests
    assert.equal(request.method, 'POST')
    assert.equal(request.path, `/bot${TOKEN}/editMessageReplyMarkup`)
    assert.deepEqual(request.body, {
      chat_id: '216437112',
      message_id: 809,
      reply_markup: markup,
    })
    assert.equal('text' in request.body, false, 'правка разметки не должна отправлять текст')
  } finally {
    await mock.close()
  }
})

test('deleteMessage отправляет chat_id и message_id', async () => {
  const mock = await startMock((_request, response) => {
    reply(response, 200, { ok: true, result: true })
  })

  try {
    const ok = await client(mock).deleteMessage('216437112', 798)
    assert.equal(ok, true)
    assert.equal(mock.requests.length, 1)
    assert.equal(mock.requests[0].path, `/bot${TOKEN}/deleteMessage`)
    assert.deepEqual(mock.requests[0].body, { chat_id: '216437112', message_id: 798 })
  } finally {
    await mock.close()
  }
})

test('deleteMessage на ok:false бросает TelegramApiError с маской токена', async () => {
  const mock = await startMock((_request, response) => {
    reply(response, 400, { ok: false, error_code: 400, description: 'Bad Request: message to delete not found' })
  })

  try {
    await assert.rejects(client(mock).deleteMessage('1', 2), (error: unknown) => {
      assert.ok(error instanceof TelegramApiError)
      const apiError = error as TelegramApiError
      assert.equal(apiError.status, 400)
      assert.match(apiError.message, /message to delete not found/)
      assert.equal(apiError.message.includes(TOKEN), false)
      return true
    })
  } finally {
    await mock.close()
  }
})
