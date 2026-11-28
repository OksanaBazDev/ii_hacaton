// FILE: workplace/src/mcp/server.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: MCP-сервер рабочего места: инструменты задач, поиска, протоколов, триажа.
//   SCOPE: stdio JSON-RPC: initialize, tools/list, tools/call.
//   DEPENDS: src/db.ts, src/core/task-model.ts, src/search.ts
//   LINKS: docs/design-remaining.md, docs/spec.md
// END_MODULE_CONTRACT

import { createInterface } from 'node:readline'
import { openDb } from '../db.ts'
import { createTask, moveTask, pathTo, type TaskStatus } from '../core/task-model.ts'
import { searchSegments } from '../search.ts'
import { eventsForDay } from '../ingest/calendar-store.ts'
import { listIntegrations } from '../core/integrations.ts'
import { savedStats } from '../core/stats.ts'
import { findPerson, transliterate, nameSimilarity } from '../core/person-search.ts'

const db = openDb(process.env.WORKPLACE_DB ?? 'workplace.db')
const tenant = process.env.WORKPLACE_TENANT ?? 'develonica'
const project = process.env.WORKPLACE_PROJECT ?? ''

const TOOLS = [
  {
    name: 'jira_search',
    description: 'Поиск задач Jira по JQL (например project = KAN ORDER BY created DESC)',
    inputSchema: { type: 'object', properties: { jql: { type: 'string' }, limit: { type: 'number' } }, required: ['jql'] },
  },
  {
    name: 'jira_issue',
    description: 'Задача Jira по ключу (KAN-1): описание, статус, исполнитель',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
  },
  {
    name: 'confluence_search',
    description: 'Поиск страниц Confluence по тексту',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] },
  },
  {
    name: 'search_kb',
    description: 'Поиск по расшифровкам встреч и базе знаний (гибридный: текст + векторы)',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] },
  },
  {
    name: 'list_tasks',
    description: 'Список задач тенанта: id, заголовок, статус, вид, исполнитель, срок',
    inputSchema: { type: 'object', properties: { status: { type: 'string' } } },
  },
  {
    name: 'create_task',
    description: 'Создать задачу в трекере',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' }, kind: { type: 'string' }, executor: { type: 'string' },
        priority: { type: 'string' }, due: { type: 'string' }, description: { type: 'string' },
      },
      required: ['title'],
    },
  },
  {
    name: 'move_task',
    description: 'Сменить статус задачи (inbox, todo, in_progress, review, done, cancelled)',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' } }, required: ['id', 'status'] },
  },
  {
    name: 'pending_triage',
    description: 'Решения триажа, ожидающие человека',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_protocols',
    description: 'Протоколы встреч тенанта',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'calendar_today',
    description: 'Встречи на дату из ЖИВОГО календаря EWS (по умолчанию сегодня, Europe/Moscow); при недоступности — из базы',
    inputSchema: { type: 'object', properties: { date: { type: 'string' } } },
  },
  {
    name: 'meetings_today',
    description: 'Записанные и разобранные встречи из базы рабочего места на дату (по умолчанию сегодня)',
    inputSchema: { type: 'object', properties: { date: { type: 'string' } } },
  },
  {
    name: 'integrations',
    description: 'Привязки тенанта к Jira, Confluence, календарю',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'stats',
    description: 'Сколько сэкономлено: письма, задачи, протоколы, часы',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'person_summary',
    description: 'Сводка по сотруднику: задачи, встречи, роль',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  {
    name: 'find_project',
    description: 'Найти проект по названию с опечатками (возвращает id, имя, уверенность)',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  {
    name: 'person_meetings',
    description: 'Встречи человека и что он на них говорил: находит по имени/фамилии и репликам спикера',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'number' } },
      required: ['query'],
    },
  },
  {
    name: 'search_protocols',
    description: 'Поиск по протоколам встреч (решения, задачи, саммари)',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
]

type Args = Record<string, unknown>

let calendarCache: { at: number; events: Awaited<ReturnType<typeof fetchLiveCalendar>> } | null = null

async function fetchLiveCalendar() {
  const { CalendarEwsClient } = await import('../connectors/calendar-ews.ts')
  return new CalendarEwsClient().fetchEvents(2, 1)
}

function moscowDate(iso: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(iso))
}

async function call(name: string, args: Args): Promise<unknown> {
  if (name === 'jira_search') {
    const { jiraSearch } = await import('../connectors/atlassian-cloud.ts')
    return jiraSearch(String(args.jql ?? 'ORDER BY created DESC'), Number(args.limit ?? 20))
  }
  if (name === 'jira_issue') {
    const { jiraIssue } = await import('../connectors/atlassian-cloud.ts')
    return jiraIssue(String(args.key ?? ''))
  }
  if (name === 'confluence_search') {
    const { confluenceSearch } = await import('../connectors/atlassian-cloud.ts')
    return confluenceSearch(String(args.query ?? ''), Number(args.limit ?? 10))
  }
  if (name === 'search_kb') {
    return searchSegments(db, String(args.query ?? ''), {
      tenantId: tenant,
      projectId: project || undefined,
      limit: Number(args.limit ?? 5),
    })
  }
  if (name === 'list_tasks') {
    const projectSql = project ? ' AND project_id = ?' : ''
    const projectArg = project ? [project] : []
    const sql = args.status
      ? `SELECT id, title, status, kind, executor, priority, due, assignee_name FROM task WHERE tenant_id = ?${projectSql} AND status = ? ORDER BY created_at DESC LIMIT 50`
      : `SELECT id, title, status, kind, executor, priority, due, assignee_name FROM task WHERE tenant_id = ?${projectSql} ORDER BY created_at DESC LIMIT 50`
    return db.prepare(sql).all(...(args.status ? [tenant, ...projectArg, args.status] : [tenant, ...projectArg]))
  }
  if (name === 'create_task') {
    const id = `task:chat:${Date.now().toString(36)}`
    const created = createTask(db, {
      id,
      tenantId: tenant,
      title: String(args.title ?? ''),
      description: args.description ? String(args.description) : null,
      kind: (args.kind as never) ?? 'own',
      executor: (args.executor as never) ?? 'human',
      priority: (args.priority as never) ?? 'normal',
      due: args.due ? String(args.due) : null,
    })
    if (project) db.prepare('UPDATE task SET project_id = ? WHERE id = ?').run(project, id)
    if (args.project) {
      const rows = db.prepare('SELECT id, name FROM project WHERE tenant_id = ?').all(tenant) as { id: string; name: string }[]
      const best = rows.map((p) => ({ ...p, score: nameSimilarity(String(args.project), p.name) })).sort((a, b) => b.score - a.score)[0]
      if (best && best.score >= 0.55) db.prepare('UPDATE task SET project_id = ? WHERE id = ?').run(best.id, id)
    }
    return created
  }
  if (name === 'move_task') {
    const id = String(args.id ?? '')
    const target = String(args.status ?? '') as TaskStatus
    const row = db.prepare('SELECT status FROM task WHERE id = ? AND tenant_id = ?').get(id, tenant) as { status: string } | undefined
    if (!row) throw new Error('задача не найдена')
    const path = pathTo(row.status, target)
    if (!path) throw new Error(`нельзя перейти ${row.status} → ${target}`)
    for (const step of path) moveTask(db, id, step)
    return { id, status: target, path }
  }
  if (name === 'pending_triage') {
    return db.prepare(
      `SELECT d.id, d.action, d.reason, s.subject FROM triage_decision d
       JOIN source_signal s ON s.id = d.signal_id
       WHERE d.tenant_id = ? AND d.status = 'proposed' ORDER BY d.created_at DESC LIMIT 20`,
    ).all(tenant)
  }
  if (name === 'list_protocols') {
    if (project) {
      return db.prepare(
        `SELECT p.id, p.meeting_id, p.summary, p.status, p.created_at
         FROM protocol p JOIN meeting m ON m.id = p.meeting_id
         WHERE p.tenant_id = ? AND m.project_id = ? ORDER BY p.created_at DESC LIMIT 20`,
      ).all(tenant, project)
    }
    return db.prepare('SELECT id, meeting_id, summary, status, created_at FROM protocol WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 20').all(tenant)
  }
  if (name === 'calendar_today') {
    const date = String(args.date ?? moscowDate(new Date().toISOString()))
    try {
      if (!calendarCache || Date.now() - calendarCache.at > 5 * 60_000) {
        calendarCache = { at: Date.now(), events: await fetchLiveCalendar() }
      }
      return {
        source: 'ews',
        date,
        events: calendarCache.events
          .filter((e) => moscowDate(e.start) === date)
          .map((e) => ({ summary: e.summary, start: e.start, end: e.end, attendees: e.attendees })),
      }
    } catch (e) {
      return {
        source: 'db',
        date,
        warning: `живой календарь недоступен: ${e instanceof Error ? e.message : String(e)}`,
        events: eventsForDay(db, tenant, date),
      }
    }
  }
  if (name === 'meetings_today') {
    const date = String(args.date ?? moscowDate(new Date().toISOString()))
    return db.prepare(
      `SELECT title, started_at, ended_at, platform FROM meeting
       WHERE tenant_id = ? AND substr(started_at, 1, 10) = ? ORDER BY started_at LIMIT 50`,
    ).all(tenant, date)
  }
  if (name === 'integrations') return listIntegrations(db, tenant)
  if (name === 'stats') {
    return savedStats(db, tenant)
  }
  if (name === 'person_summary') {
    const query = String(args.query ?? '')
    const match = findPerson(db, query)
    if (!match) return { found: false, query, hint: 'не нашёл похожего имени; уточните фамилию' }
    const person = match.person
    const surname = person.name.split(/\s+/).filter((t) => t.length > 2).pop() ?? person.name
    const like = `%${query}%`
    const translitLike = `%${transliterate(query)}%`
    const nameLike = `%${surname}%`
    const tasks = db.prepare(
      'SELECT title, status, due FROM task WHERE tenant_id = ? AND (assignee_name LIKE ? OR assignee_name LIKE ? OR assignee_name LIKE ? OR assignee = ?) ORDER BY created_at DESC LIMIT 10',
    ).all(tenant, like, translitLike, nameLike, person.id)
    const meetings = db.prepare(
      'SELECT COUNT(1) AS n FROM meeting WHERE tenant_id = ? AND (participants_json LIKE ? OR participants_json LIKE ? OR participants_json LIKE ?)',
    ).get(tenant, like, translitLike, nameLike) as { n: number }
    return {
      found: true,
      person: { id: person.id, name: person.name, position: person.post },
      matchScore: match.score,
      alternatives: match.alternatives,
      tasks,
      meetings: meetings.n,
    }
  }
  if (name === 'person_meetings') {
    const query = String(args.query ?? '')
    const match = findPerson(db, query)
    const personName = match?.person.name ?? query
    const tokens = [...new Set([personName, query, ...personName.split(/\s+/), ...query.split(/\s+/)])]
      .map((t) => t.trim())
      .filter((t) => t.length > 2)
    const clauses = tokens.map(() => '(s.speaker_raw LIKE ? OR m.participants_json LIKE ?)').join(' OR ')
    const params = tokens.flatMap((t) => [`%${t}%`, `%${t}%`])
    const rows = db.prepare(
      `SELECT m.id, m.title, m.started_at, COUNT(s.id) AS replicas
       FROM meeting m LEFT JOIN segment s ON s.meeting_id = m.id
       WHERE m.tenant_id = ? AND (${clauses})
       GROUP BY m.id ORDER BY m.started_at DESC LIMIT ?`,
    ).all(tenant, ...params, Number(args.limit ?? 5)) as { id: string; title: string; started_at: string; replicas: number }[]
    const meetings = rows.map((row) => {
      const segments = db.prepare(
        `SELECT speaker_raw AS speaker, text FROM segment WHERE meeting_id = ? AND (${tokens.map(() => 'speaker_raw LIKE ?').join(' OR ')})
         AND length(text) > 20 ORDER BY idx LIMIT 8`,
      ).all(row.id, ...tokens.map((t) => `%${t}%`)) as { speaker: string; text: string }[]
      const protocol = db.prepare('SELECT summary, status FROM protocol WHERE meeting_id = ? AND tenant_id = ?').get(row.id, tenant) as
        | { summary: string; status: string }
        | undefined
      return { ...row, protocol: protocol ?? null, quotes: segments }
    })
    return { person: match ? { name: match.person.name, score: match.score } : null, meetings }
  }
  if (name === 'find_project') {
    const query = String(args.query ?? '')
    const rows = db.prepare('SELECT id, name FROM project WHERE tenant_id = ?').all(tenant) as { id: string; name: string }[]
    const scored = rows
      .map((p) => ({ ...p, score: Math.max(nameSimilarity(query, p.name), nameSimilarity(query, p.id)) }))
      .sort((a, b) => b.score - a.score)
    const best = scored[0]
    if (!best || best.score < 0.55) return { found: false, query, alternatives: scored.slice(0, 3) }
    return { found: true, project: best, alternatives: scored.slice(1, 4) }
  }
  if (name === 'search_protocols') {
    const query = String(args.query ?? '')
    if (project) {
      return db.prepare(
        `SELECT p.id, p.meeting_id, p.summary, p.status, p.created_at
         FROM protocol p JOIN meeting m ON m.id = p.meeting_id
         WHERE p.tenant_id = ? AND m.project_id = ? AND (p.summary LIKE ? OR p.payload LIKE ?)
         ORDER BY p.created_at DESC LIMIT 10`,
      ).all(tenant, project, `%${query}%`, `%${query}%`)
    }
    return db.prepare(
      `SELECT id, meeting_id, summary, status, created_at FROM protocol
       WHERE tenant_id = ? AND (summary LIKE ? OR payload LIKE ?) ORDER BY created_at DESC LIMIT 10`,
    ).all(tenant, `%${query}%`, `%${query}%`)
  }
  throw new Error(`неизвестный инструмент: ${name}`)
}

function send(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

const rl = createInterface({ input: process.stdin })
rl.on('line', async (line) => {
  if (!line.trim()) return
  let message: { id?: number; method?: string; params?: { name?: string; arguments?: Args } }
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message.id === undefined) return
  try {
    if (message.method === 'initialize') {
      send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'workplace', version: '0.1.0' } } })
      return
    }
    if (message.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } })
      return
    }
    if (message.method === 'tools/call') {
      const result = await call(String(message.params?.name ?? ''), message.params?.arguments ?? {})
      send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } })
      return
    }
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `метод не найден: ${message.method}` } })
  } catch (e) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: e instanceof Error ? e.message : String(e) } })
  }
})
