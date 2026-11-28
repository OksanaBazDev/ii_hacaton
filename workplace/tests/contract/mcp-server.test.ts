import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { McpClient } from '../../src/connectors/mcp.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `mcp-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('develonica','Девелоника')").run()
db.close()

const client = new McpClient({
  command: process.execPath,
  args: ['src/mcp/server.ts'],
  env: { ...process.env, WORKPLACE_DB: dbPath, WORKPLACE_TENANT: 'develonica' } as Record<string, string>,
  timeoutMs: 20_000,
})

test('MCP-сервер отдаёт инструменты', async () => {
  await client.start()
  const tools = await client.listTools()
  const names = tools.map((t) => t.name)
  for (const expected of ['search_kb', 'list_tasks', 'create_task', 'move_task', 'pending_triage', 'list_protocols']) {
    assert.ok(names.includes(expected), `нет инструмента ${expected}`)
  }
})

test('через MCP создаётся задача и меняется статус', async () => {
  const created = (await client.callTool('create_task', { title: 'Задача из MCP', kind: 'own' })) as {
    content: { text: string }[]
  }
  const createdData = JSON.parse(created.content[0].text) as { id: string; status: string }
  assert.equal(createdData.status, 'inbox')

  const moved = (await client.callTool('move_task', { id: createdData.id, status: 'in_progress' })) as {
    content: { text: string }[]
  }
  const movedData = JSON.parse(moved.content[0].text) as { status: string; path: string[] }
  assert.equal(movedData.status, 'in_progress')
  assert.ok(movedData.path.length > 0)

  const list = (await client.callTool('list_tasks', {})) as { content: { text: string }[] }
  const rows = JSON.parse(list.content[0].text) as { title: string }[]
  assert.ok(rows.some((r) => r.title === 'Задача из MCP'))
})

after(async () => {
  await client.close().catch(() => {})
  if (existsSync(dbPath)) rmSync(dbPath, { force: true, recursive: false })
})
