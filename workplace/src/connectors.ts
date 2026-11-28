// FILE: workplace/src/connectors.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Реестр внешних коннекторов и отправка/приём задач через них.
//   SCOPE: типы file | jira | webhook, конфиг с подстановкой ${ENV}, привязки external_link.
//   DEPENDS: src/db.ts
//   LINKS: workplace/README.md
// END_MODULE_CONTRACT

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AtlassianClient } from './connectors/atlassian.ts'
import { DevelonicaRest } from './connectors/develonica-rest.ts'
import type { Db } from './db.ts'

const here = dirname(fileURLToPath(import.meta.url))

export interface ConnectorRow {
  id: string
  type: string
  title: string
  config: Record<string, unknown>
  enabled: number
}

export interface PushResult {
  connector: string
  externalId: string
  url: string | null
}

interface TaskRow {
  id: string
  title: string
  description: string | null
  status: string
  priority: string
  due: string | null
  project_id: string | null
  source_extract_id: string | null
}

export interface ConnectorImpl {
  type: string
  title: string
  capabilities: ('task.push' | 'task.pull')[]
  push?: (task: TaskRow, config: Record<string, unknown>) => Promise<{ externalId: string; url: string | null }>
  pull?: (externalId: string, config: Record<string, unknown>) => Promise<string>
  validate?: (config: Record<string, unknown>) => string | null
}

// Подстановка ${ENV} в строках конфига, чтобы токены не лежали в базе.
function expand(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => process.env[name] ?? '')
  }
  if (Array.isArray(value)) return value.map(expand)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, expand(v)]))
  }
  return value
}

const fileConnector: ConnectorImpl = {
  type: 'file',
  title: 'Файл (outbox)',
  capabilities: ['task.push'],
  validate: () => null,
  async push(task, config) {
    const dir = String(config.dir ?? 'outbox')
    const target = isAbsolute(dir) ? dir : join(here, '..', dir)
    mkdirSync(target, { recursive: true })
    const file = join(target, `${task.id.replace(/[^\w.-]+/g, '_')}.md`)
    const body = [
      `# ${task.title}`,
      '',
      task.description ?? '',
      '',
      `- статус: ${task.status}`,
      `- приоритет: ${task.priority}`,
      `- срок: ${task.due ?? '—'}`,
      `- проект: ${task.project_id ?? '—'}`,
      task.source_extract_id ? `- из встречи: ${task.source_extract_id}` : '',
      '',
    ].join('\n')
    writeFileSync(file, body, 'utf8')
    return { externalId: file, url: null }
  },
}

const jiraConnector: ConnectorImpl = {
  type: 'jira',
  title: 'Jira',
  capabilities: ['task.push', 'task.pull'],
  validate(config) {
    const baseUrl = String(config.baseUrl ?? process.env.JIRA_BASE_URL ?? '')
    const token = String(config.token ?? process.env.JIRA_TOKEN ?? '')
    const project = String(config.project ?? process.env.JIRA_PROJECT ?? '')
    if (!baseUrl || !token || !project) return 'нужны baseUrl, token и project (или JIRA_BASE_URL/JIRA_TOKEN/JIRA_PROJECT)'
    return null
  },
  async push(task, config) {
    const baseUrl = String(config.baseUrl ?? process.env.JIRA_BASE_URL ?? '').replace(/\/$/, '')
    const token = String(config.token ?? process.env.JIRA_TOKEN ?? '')
    const email = String(config.email ?? process.env.JIRA_EMAIL ?? '')
    const projectKey = String(config.project ?? process.env.JIRA_PROJECT ?? '')
    const issueType = String(config.issueType ?? 'Task')
    const priority = task.priority === 'high' ? 'High' : task.priority === 'low' ? 'Low' : 'Medium'

    const auth = Buffer.from(`${email}:${token}`).toString('base64')
    const res = await fetch(`${baseUrl}/rest/api/2/issue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Basic ${auth}` },
      body: JSON.stringify({
        fields: {
          project: { key: projectKey },
          summary: task.title.slice(0, 250),
          description: [task.description ?? '', task.source_extract_id ? `\n\nИсточник: ${task.source_extract_id}` : ''].join(''),
          issuetype: { name: issueType },
          priority: { name: priority },
          ...(task.due ? { duedate: task.due.slice(0, 10) } : {}),
        },
      }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) throw new Error(`jira ${res.status}: ${(await res.text()).slice(0, 300)}`)
    const body = (await res.json()) as { key?: string }
    const key = body.key ?? ''
    return { externalId: key, url: key ? `${baseUrl}/browse/${key}` : null }
  },
  async pull(externalId, config) {
    const baseUrl = String(config.baseUrl ?? process.env.JIRA_BASE_URL ?? '').replace(/\/$/, '')
    const token = String(config.token ?? process.env.JIRA_TOKEN ?? '')
    const email = String(config.email ?? process.env.JIRA_EMAIL ?? '')
    const auth = Buffer.from(`${email}:${token}`).toString('base64')
    const res = await fetch(`${baseUrl}/rest/api/2/issue/${externalId}?fields=status`, {
      headers: { authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) throw new Error(`jira ${res.status}`)
    const body = (await res.json()) as { fields?: { status?: { statusCategory?: { key?: string } } } }
    const category = body.fields?.status?.statusCategory?.key
    return category === 'done' ? 'done' : category === 'indeterminate' ? 'in_progress' : 'open'
  },
}

const webhookConnector: ConnectorImpl = {
  type: 'webhook',
  title: 'Webhook',
  capabilities: ['task.push'],
  validate: (config) => (config.url ? null : 'нужен url'),
  async push(task, config) {
    const url = String(config.url)
    const headers = (config.headers as Record<string, string> | undefined) ?? {}
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({
        id: task.id,
        title: task.title,
        description: task.description,
        status: task.status,
        priority: task.priority,
        due: task.due,
        project: task.project_id,
        source: task.source_extract_id,
      }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) throw new Error(`webhook ${res.status}`)
    return { externalId: task.id, url }
  },
}

const jiraVpnConnector: ConnectorImpl = {
  type: 'jira-vpn',
  title: 'Jira закрытого контура (через VPN)',
  capabilities: ['task.push'],
  validate: (config) => (String(config.projectKey ?? '').trim() ? null : 'нужен projectKey'),
  push: async (task, config) => {
    if (config.allowWrite !== true) {
      return { externalId: `preview:${task.id}`, url: null }
    }
    const client = new AtlassianClient()
    const res = (await client.createIssue({
      projectKey: String(config.projectKey),
      summary: task.title,
      description: task.description ?? '',
      issueType: typeof config.issueType === 'string' ? config.issueType : 'Task',
    })) as { key?: string; url?: string; error?: string }
    if (!res.key) throw new Error(res.error ?? 'Jira не вернула ключ задачи')
    return { externalId: res.key, url: res.url ?? null }
  },
}

const jiraDevelonicaConnector: ConnectorImpl = {
  type: 'jira-develonica',
  title: 'Jira Девелоники (через браузер)',
  capabilities: ['task.push'],
  validate: (config) => (String(config.projectKey ?? '').trim() ? null : 'нужен projectKey'),
  push: async (task, config) => {
    if (config.allowWrite !== true) {
      return { externalId: `preview:${task.id}`, url: null }
    }
    const rest = new DevelonicaRest({ host: 'jira' })
    const res = (await rest.request('/rest/api/2/issue', {
      method: 'POST',
      body: {
        fields: {
          project: { key: String(config.projectKey) },
          summary: task.title,
          description: task.description ?? '',
          issuetype: { name: String(config.issueType ?? 'Task') },
        },
      },
    })) as { key?: string }
    if (!res.key) throw new Error('Jira Девелоники не вернула ключ задачи')
    return { externalId: res.key, url: `https://jira.develonica.group/browse/${res.key}` }
  },
}

export const IMPLS: Record<string, ConnectorImpl> = {
  file: fileConnector,
  jira: jiraConnector,
  'jira-vpn': jiraVpnConnector,
  'jira-develonica': jiraDevelonicaConnector,
  webhook: webhookConnector,
}

export function seedConnectors(db: Db): void {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO connector(id, type, title, config, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)`,
  )
  stmt.run('file', 'file', 'Файл (outbox)', JSON.stringify({ dir: 'outbox' }), new Date().toISOString())
  stmt.run('jira', 'jira', 'Jira', JSON.stringify({}), new Date().toISOString())
}

function toRow(r: { id: string; type: string; title: string; config: string; enabled: number }): ConnectorRow {
  let config: Record<string, unknown> = {}
  try {
    config = JSON.parse(r.config) as Record<string, unknown>
  } catch {
    config = {}
  }
  return { ...r, config }
}

export function listConnectors(db: Db): ConnectorRow[] {
  return (db.prepare('SELECT id, type, title, config, enabled FROM connector ORDER BY id').all() as any[])
    .map(toRow)
}

export function addConnector(
  db: Db,
  input: { id: string; type: string; title?: string; config?: Record<string, unknown> },
): ConnectorRow {
  const impl = IMPLS[input.type]
  if (!impl) throw new Error(`неизвестный тип коннектора: ${input.type} (есть: ${Object.keys(IMPLS).join(', ')})`)
  const id = input.id.trim().toLowerCase()
  if (!/^[a-z][a-z0-9_-]{1,31}$/.test(id)) throw new Error('id коннектора: латиница, 2–32 символа')
  db.prepare(
    `INSERT INTO connector(id, type, title, config, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(id) DO UPDATE SET type = excluded.type, title = excluded.title, config = excluded.config, enabled = 1`,
  ).run(id, input.type, input.title ?? impl.title, JSON.stringify(input.config ?? {}), new Date().toISOString())
  return toRow(db.prepare('SELECT id, type, title, config, enabled FROM connector WHERE id = ?').get(id) as any)
}

export function setConnectorEnabled(db: Db, id: string, enabled: boolean): void {
  db.prepare('UPDATE connector SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id)
}

export function connectorStatus(db: Db): { id: string; type: string; title: string; enabled: boolean; ready: boolean; problem: string | null; capabilities: string[] }[] {
  return listConnectors(db).map((c) => {
    const impl = IMPLS[c.type]
    const problem = impl?.validate ? impl.validate(expand(c.config) as Record<string, unknown>) : 'неизвестный тип'
    return {
      id: c.id,
      type: c.type,
      title: c.title,
      enabled: Boolean(c.enabled),
      ready: !problem,
      problem: problem ?? null,
      capabilities: impl?.capabilities ?? [],
    }
  })
}

export async function pushTaskVia(db: Db, taskId: string, connectorId: string): Promise<PushResult> {
  const task = db.prepare('SELECT * FROM task WHERE id = ?').get(taskId) as TaskRow | undefined
  if (!task) throw new Error(`задача не найдена: ${taskId}`)

  const row = toRow(db.prepare('SELECT id, type, title, config, enabled FROM connector WHERE id = ?').get(connectorId) as any)
  if (!row?.id) throw new Error(`коннектор не найден: ${connectorId}`)
  if (!row.enabled) throw new Error(`коннектор выключен: ${connectorId}`)

  const impl = IMPLS[row.type]
  if (!impl?.push) throw new Error(`коннектор ${connectorId} не умеет отправлять задачи`)

  const config = expand(row.config) as Record<string, unknown>
  const problem = impl.validate?.(config)
  if (problem) throw new Error(`${connectorId}: ${problem}`)

  const result = await impl.push(task, config)
  db.prepare(
    `INSERT INTO external_link(entity_type, entity_id, system, external_id, url, synced_at)
     VALUES ('task', ?, ?, ?, ?, ?)
     ON CONFLICT(entity_type, entity_id, system) DO UPDATE SET
       external_id = excluded.external_id, url = excluded.url, synced_at = excluded.synced_at`,
  ).run(taskId, connectorId, result.externalId, result.url, new Date().toISOString())

  return { connector: connectorId, ...result }
}

export async function pullTaskVia(db: Db, taskId: string, connectorId: string): Promise<string | null> {
  const row = toRow(db.prepare('SELECT id, type, title, config, enabled FROM connector WHERE id = ?').get(connectorId) as any)
  if (!row?.id) throw new Error(`коннектор не найден: ${connectorId}`)
  const impl = IMPLS[row.type]
  if (!impl?.pull) throw new Error(`коннектор ${connectorId} не умеет принимать статусы`)

  const link = db.prepare(
    'SELECT external_id FROM external_link WHERE entity_type = ? AND entity_id = ? AND system = ?',
  ).get('task', taskId, connectorId) as { external_id: string } | undefined
  if (!link) return null

  const status = await impl.pull(link.external_id, expand(row.config) as Record<string, unknown>)
  db.prepare('UPDATE task SET status = ?, updated_at = ? WHERE id = ?')
    .run(status, new Date().toISOString(), taskId)
  return status
}
