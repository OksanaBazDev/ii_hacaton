// Публикация утверждённого протокола на страницу Confluence.
import type { Db } from '../db.ts'
import { atlassianConfig, atlassianRequest } from './atlassian-cloud.ts'

export interface ConfluencePublishResult {
  pageId: string
  url: string
  title: string
  created: boolean
}

interface ProtocolRow {
  id: string
  meeting_id: string
  summary: string
  payload: string
}

const escape = (s: unknown) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function firstLine(summary: string): string {
  return (summary.split('\n').map((x) => x.trim()).find(Boolean) ?? 'Протокол встречи').slice(0, 160)
}

function storageBody(row: ProtocolRow): string {
  let payload: any = {}
  try { payload = JSON.parse(row.payload) } catch { payload = {} }
  const decisions: any[] = Array.isArray(payload.decisions) ? payload.decisions : []
  const tasks: any[] = Array.isArray(payload.tasks) ? payload.tasks : []
  const meetings: any[] = Array.isArray(payload.meetings) ? payload.meetings : []
  const parts: string[] = []
  parts.push(`<h1>${escape(firstLine(row.summary))}</h1>`)
  parts.push(`<p>${escape(payload.summary ?? row.summary).replace(/\n/g, '</p><p>')}</p>`)
  if (decisions.length) {
    parts.push('<h2>Решения</h2><ul>')
    for (const d of decisions) parts.push(`<li>${escape(d.text ?? d.title ?? d)}</li>`)
    parts.push('</ul>')
  }
  if (tasks.length) {
    parts.push('<h2>Задачи</h2><table><tbody><tr><th>Задача</th><th>Исполнитель</th><th>Срок</th></tr>')
    for (const t of tasks) {
      parts.push(`<tr><td>${escape(t.title ?? t.text ?? t)}</td><td>${escape(t.assignee ?? '')}</td><td>${escape(t.due ?? '')}</td></tr>`)
    }
    parts.push('</tbody></table>')
  }
  if (meetings.length) {
    parts.push('<h2>Встречи</h2><ul>')
    for (const m of meetings) {
      const link = m.location ? ` — <a href="${escape(m.location)}">${escape(m.location)}</a>` : ''
      const code = m.accessCode ? ` (код ${escape(m.accessCode)})` : ''
      parts.push(`<li><strong>${escape(m.title ?? 'Встреча')}</strong>: ${escape(m.when ?? '')}${code}${link}</li>`)
    }
    parts.push('</ul>')
  }
  parts.push(`<p><small>Протокол ${escape(row.id)} · опубликован аватаром руководителя</small></p>`)
  return parts.join('\n')
}

export async function publishProtocolToConfluence(db: Db, protocolId: string, tenantId: string): Promise<ConfluencePublishResult> {
  const cfg = atlassianConfig()
  if (!cfg.confluenceBase || !cfg.user || !process.env.ATLASSIAN_TOKEN) {
    throw new Error('confluence: не настроены ATLASSIAN_CONFLUENCE_BASE/USER/TOKEN')
  }
  const row = db.prepare('SELECT id, meeting_id, summary, payload FROM protocol WHERE id = ? AND tenant_id = ?').get(protocolId, tenantId) as
    | ProtocolRow
    | undefined
  if (!row) throw new Error(`confluence: протокол не найден: ${protocolId}`)

  const space = process.env.ATLASSIAN_CONFLUENCE_SPACE ?? 'OOP'
  let payloadTitle = ''
  try { payloadTitle = String((JSON.parse(row.payload) as { title?: string }).title ?? '') } catch {}
  const meeting = db.prepare('SELECT title, started_at FROM meeting WHERE id = ?').get(row.meeting_id) as
    | { title?: string; started_at?: string }
    | undefined
  let meetingDate = ''
  if (meeting?.started_at) {
    try { meetingDate = new Date(meeting.started_at).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Moscow' }) } catch {}
  }
  const derived = meeting?.title ? `Протокол: ${meeting.title}${meetingDate ? ` · ${meetingDate}` : ''}` : `Протокол: ${firstLine(row.summary)}`
  const title = payloadTitle.trim() || derived
  const body = storageBody(row)

  const linked = db.prepare(
    "SELECT external_id FROM external_link WHERE entity_type = 'protocol' AND entity_id = ? AND system = 'confluence'",
  ).get(protocolId) as { external_id: string } | undefined
  let existing: { id: string; version?: { number?: number } } | undefined
  if (linked?.external_id) {
    const page = atlassianRequest(cfg.confluenceBase, `/rest/api/content/${encodeURIComponent(linked.external_id)}?expand=version`) as {
      id?: string
      version?: { number?: number }
    }
    if (page.id) existing = { id: page.id, version: page.version }
  }
  if (!existing) {
    const found = atlassianRequest(
      cfg.confluenceBase,
      `/rest/api/content?spaceKey=${encodeURIComponent(space)}&title=${encodeURIComponent(title)}&limit=1&expand=version,body.storage`,
    ) as { results?: { id: string; version?: { number?: number } }[] }
    existing = found.results?.[0]
  }
  let pageId = ''
  let created = false
  if (existing?.id) {
    pageId = existing.id
    const nextVersion = Number(existing.version?.number ?? 0) + 1
    atlassianRequest(cfg.confluenceBase, `/rest/api/content/${encodeURIComponent(pageId)}`, {
      method: 'PUT',
      body: {
        id: pageId,
        type: 'page',
        title,
        space: { key: space },
        body: { storage: { value: body, representation: 'storage' } },
        version: { number: nextVersion },
      },
    })
  } else {
    const createdPage = atlassianRequest(cfg.confluenceBase, '/rest/api/content', {
      method: 'POST',
      body: {
        type: 'page',
        title,
        space: { key: space },
        body: { storage: { value: body, representation: 'storage' } },
      },
    }) as { id?: string; _links?: { webui?: string } }
    pageId = String(createdPage.id ?? '')
    created = true
  }

  const webui = (atlassianRequest(cfg.confluenceBase, `/rest/api/content/${encodeURIComponent(pageId)}?expand=_links`) as {
    _links?: { webui?: string }
  })._links?.webui
  const url = `${cfg.confluenceBase}${webui ?? `/spaces/${space}/pages/${pageId}`}`

  db.prepare(
    `INSERT OR REPLACE INTO external_link(entity_type, entity_id, system, external_id, url, synced_at)
     VALUES ('protocol', ?, 'confluence', ?, ?, ?)`,
  ).run(protocolId, pageId, url, new Date().toISOString())

  return { pageId, url, title, created }
}

export function protocolConfluenceLink(db: Db, protocolId: string): { external_id: string; url: string } | undefined {
  return db.prepare(
    "SELECT external_id, url FROM external_link WHERE entity_type = 'protocol' AND entity_id = ? AND system = 'confluence'",
  ).get(protocolId) as { external_id: string; url: string } | undefined
}
