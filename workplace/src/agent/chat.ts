// FILE: workplace/src/agent/chat.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Свободный чат с агентом: текст в Telegram или веб-виджете.
//   SCOPE: запуск агента с MCP-сервером рабочего места, короткий ответ.
//   DEPENDS: @openai/agents, src/mcp/server.ts, src/agent/run.ts
//   LINKS: docs/design-chat.md
// END_MODULE_CONTRACT

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Agent, MCPServerStdio, run } from '@openai/agents'
import { createModel } from './run.ts'
import { buildInstructionsHint } from './learning.ts'
import { openDb } from '../db.ts'

export interface ExternalServerDef {
  name: string
  command: string
  args?: string[]
  env?: Record<string, string>
}

export function readExternalServerDefs(path = join(process.cwd(), 'config', 'mcp-servers.json')): ExternalServerDef[] {
  if (!existsSync(path)) return []
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as ExternalServerDef[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export async function connectExternalServers(defs: ExternalServerDef[]): Promise<MCPServerStdio[]> {
  const connected: MCPServerStdio[] = []
  for (const def of defs) {
    const server = new MCPServerStdio({
      name: def.name,
      command: def.command,
      args: def.args ?? [],
      env: { ...process.env, ...(def.env ?? {}) } as Record<string, string>,
    })
    try {
      await server.connect()
      connected.push(server)
    } catch {
      await server.close().catch(() => {})
    }
  }
  return connected
}

const INSTRUCTIONS = `Ты — ИИ-помощник руководителя внутри его рабочего места.

Твои инструменты: поиск по базе знаний (search_kb), список задач (list_tasks),
создание задачи (create_task), смена статуса (move_task), очередь решений (pending_triage),
протоколы (list_protocols, search_protocols), календарь (calendar_today — живой EWS),
записанные встречи (meetings_today), привязки систем (integrations),
статистика экономии (stats), сводка по человеку (person_summary), встречи человека и его реплики (person_meetings), поиск проекта (find_project), задачи Jira (jira_search/jira_issue), страницы Confluence (confluence_search).

Правила:
- отвечай коротко и по делу, по-русски;
- если просят создать или передвинуть задачу — сделай это инструментом и подтверди результат;
- если данных не хватает — задай один уточняющий вопрос;
- не выдумывай факты: если поиск ничего не нашёл, так и скажи;
- не выходи за пределы указанного тенанта и проекта;
- про встречи отвечай по ЖИВОМУ календарю (calendar_today) и записанным встречам (meetings_today), а не по памяти;
- на вопрос «что говорил/обсуждал человек на встречах» вызывай person_meetings и цитируй реплики, а не отвечай «нет данных».`

export interface ChatResult {
  answer: string
  steps: number
}

export interface ChatOptions {
  maxTurns?: number
  projectId?: string
  spoken?: boolean
}

export async function chatWithAgent(
  dbPath: string,
  tenantId: string,
  text: string,
  opts: ChatOptions = {},
): Promise<ChatResult> {
  const scope = opts.projectId
    ? `Тенант: ${tenantId}. Проект: ${opts.projectId}. Работай только с данными этого проекта и тенанта, данные других проектов не используй.`
    : `Тенант: ${tenantId}. Работай только с данными этого тенанта.`
  const voice = opts.spoken
    ? '\n- ответ прозвучит голосом: 2–4 коротких предложения, без списков, ссылок и markdown.'
    : ''
  let rules = ''
  try {
    const local = openDb(dbPath)
    rules = buildInstructionsHint(local, tenantId)
    local.close()
  } catch {
    rules = ''
  }
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date())
  const server = new MCPServerStdio({
    name: 'workplace',
    command: process.execPath,
    args: [join(process.cwd(), 'src', 'mcp', 'server.ts')],
    env: {
      ...process.env,
      WORKPLACE_DB: dbPath,
      WORKPLACE_TENANT: tenantId,
      WORKPLACE_PROJECT: opts.projectId ?? '',
    } as Record<string, string>,
  })

  await server.connect()
  const external = await connectExternalServers(readExternalServerDefs())
  try {
    const agent = new Agent({
      name: 'assistant',
      model: createModel(),
      instructions: `${INSTRUCTIONS}\n\n${scope}\nСегодня: ${today} (Europe/Moscow). Для «вчера»/«завтра» вычисли дату и передай её в calendar_today.${voice}${rules ? `\n\n${rules}` : ''}`,
      mcpServers: [server, ...external],
    })
    const result = await run(agent, text, { maxTurns: opts.maxTurns ?? 8 })
    return {
      answer: String(result.finalOutput ?? '').trim() || 'Не смог сформулировать ответ.',
      steps: result.newItems.length,
    }
  } finally {
    await server.close().catch(() => {})
    await Promise.all(external.map((s) => s.close().catch(() => {})))
  }
}
