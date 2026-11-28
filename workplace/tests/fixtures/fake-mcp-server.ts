// FILE: workplace/tests/fixtures/fake-mcp-server.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Фейковый stdio MCP-сервер для контрактных тестов клиента.
//   SCOPE: JSON-RPC 2.0 построчно; initialize, tools/list (echo, sum), tools/call;
//          notifications/initialized игнорируются; инструмент 'hang' намеренно не отвечает.
//   DEPENDS: node:readline
//   LINKS: workplace/src/connectors/mcp.ts, workplace/tests/contract/mcp.test.ts
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   main - читает stdin построчно и отвечает на JSON-RPC
//   TOOLS - описания echo и sum для tools/list
// END_MODULE_MAP

import { createInterface } from 'node:readline'

interface RpcRequest {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: unknown
}

interface ToolCallParams {
  name?: string
  arguments?: Record<string, unknown>
}

const TOOLS = [
  {
    name: 'echo',
    description: 'Возвращает переданный текст без изменений',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Текст для повтора' } },
      required: ['text'],
    },
  },
  {
    name: 'sum',
    description: 'Складывает два числа',
    inputSchema: {
      type: 'object',
      properties: {
        a: { type: 'number', description: 'Первое слагаемое' },
        b: { type: 'number', description: 'Второе слагаемое' },
      },
      required: ['a', 'b'],
    },
  },
]

function send(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function reply(id: number | string, result: unknown): void {
  send({ jsonrpc: '2.0', id, result })
}

function replyError(id: number | string, code: number, message: string): void {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function handleToolCall(id: number | string, params: unknown): void {
  const call = (params ?? {}) as ToolCallParams
  const name = call.name
  const args = call.arguments ?? {}

  // Специально не отвечаем: тест проверяет таймаут клиента.
  if (name === 'hang') return

  if (name === 'echo') {
    const text = typeof args.text === 'string' ? args.text : String(args.text ?? '')
    reply(id, { content: [{ type: 'text', text }] })
    return
  }

  if (name === 'sum') {
    const total = Number(args.a ?? 0) + Number(args.b ?? 0)
    reply(id, {
      content: [{ type: 'text', text: `${total}` }],
      structuredContent: { total },
    })
    return
  }

  replyError(id, -32602, `неизвестный инструмент: ${String(name)}`)
}

function handleLine(line: string): void {
  const text = line.trim()
  if (!text) return

  let message: RpcRequest
  try {
    message = JSON.parse(text) as RpcRequest
  } catch {
    process.stderr.write(`fake-mcp-server: строка не является JSON: ${text.slice(0, 200)}\n`)
    return
  }

  // Нотификации (в т.ч. notifications/initialized) не имеют id и не требуют ответа.
  if (message.id === undefined || message.id === null) return
  const id = message.id

  switch (message.method) {
    case 'initialize':
      reply(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-mcp-server', version: '0.1.0' },
      })
      return
    case 'tools/list':
      reply(id, { tools: TOOLS })
      return
    case 'tools/call':
      handleToolCall(id, message.params)
      return
    case 'ping':
      reply(id, {})
      return
    default:
      replyError(id, -32601, `метод не поддерживается: ${String(message.method)}`)
  }
}

const reader = createInterface({ input: process.stdin })
reader.on('line', handleLine)
reader.on('close', () => {
  process.exit(0)
})
