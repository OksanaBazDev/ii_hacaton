// FILE: workplace/tests/contract/mcp.test.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Контрактные тесты stdio MCP-клиента против фейкового сервера.
//   SCOPE: listTools, callTool(echo), таймаут зависшего инструмента, close.
//   DEPENDS: node:test, node:assert/strict, src/connectors/mcp.ts, tests/fixtures/fake-mcp-server.ts
//   LINKS: workplace/src/connectors/mcp.ts
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   FAKE_SERVER - абсолютный путь к tests/fixtures/fake-mcp-server.ts
//   createClient - собирает McpClient, запускающий фейковый сервер
// END_MODULE_MAP

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpClient, McpError } from '../../src/connectors/mcp.ts'
import type { ToolInfo } from '../../src/connectors/mcp.ts'

const here = dirname(fileURLToPath(import.meta.url))
const FAKE_SERVER = join(here, '..', 'fixtures', 'fake-mcp-server.ts')

interface TextContent {
  type: string
  text: string
}

interface ToolResult {
  content: TextContent[]
  structuredContent?: { total?: number }
}

function createClient(options: { timeoutMs?: number } = {}): McpClient {
  return new McpClient({
    command: process.execPath,
    args: [FAKE_SERVER],
    timeoutMs: options.timeoutMs ?? 5_000,
  })
}

test('listTools возвращает echo и sum', async () => {
  const client = createClient()
  await client.start()
  try {
    const tools: ToolInfo[] = await client.listTools()
    assert.equal(tools.length, 2)
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      ['echo', 'sum'],
    )
    for (const tool of tools) {
      assert.equal(typeof tool.description, 'string')
      assert.equal(typeof tool.inputSchema, 'object')
    }
  } finally {
    await client.close()
  }
})

test("callTool('echo') возвращает переданный текст", async () => {
  const client = createClient()
  await client.start()
  try {
    const result = (await client.callTool('echo', { text: 'привет' })) as ToolResult
    assert.equal(result.content[0]?.text, 'привет')
    assert.match(JSON.stringify(result), /привет/)
  } finally {
    await client.close()
  }
})

test('таймаут: сервер игнорирует инструмент hang', async () => {
  const client = createClient({ timeoutMs: 500 })
  await client.start()
  try {
    await assert.rejects(client.callTool('hang', {}), (error: unknown) => {
      assert.ok(error instanceof McpError, 'ожидалась McpError')
      assert.match(error.message, /таймаут/i)
      assert.match(error.message, /500/)
      return true
    })
  } finally {
    await client.close()
  }
})

test('close() завершает процесс, повторный callTool падает', async () => {
  const client = createClient()
  await client.start()
  assert.equal(client.isRunning, true)

  await client.close()
  assert.equal(client.isRunning, false)

  // close() идемпотентен
  await client.close()

  await assert.rejects(client.callTool('echo', { text: 'после close' }), /закрыт/)
})
