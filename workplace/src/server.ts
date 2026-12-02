// FILE: workplace/src/server.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Локальный HTTP-сервер с API и веб-интерфейсом для базы рабочего места.
//   SCOPE: обзор, дерево, встречи, извлечения, поиск, приём/отклонение.
//   DEPENDS: src/db.ts, src/extractor.ts, src/search.ts
//   LINKS: workplace/README.md
// END_MODULE_CONTRACT

import { createServer } from 'node:http'
import { demoToday } from './core/demo-date.ts'
import { todaySnapshot } from './core/today.ts'
import { syncMailbox } from './core/mail-sync.ts'
import { DION_ROOM_URL } from './core/dion.ts'
import { listDebtors, notifyDebtors } from './core/debtors.ts'
import { mkdirSync, readFileSync, unlinkSync, writeFileSync, appendFileSync, existsSync } from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDb, type Db } from './db.ts'
import { logEvent } from './db.ts'
import { acceptExtract, rejectExtract } from './extractor.ts'
import { searchSegments } from './search.ts'
import { applyAttribution } from './attribution.ts'
import { duplicateCandidates, mergePersons, identityKinds, addIdentity, addIdentityKind, setKindEnabled } from './identity.ts'
import { connectorStatus, addConnector, setConnectorEnabled, pushTaskVia, pullTaskVia, IMPLS } from './connectors.ts'
import { pickAgentTasks, runAgentTask } from './agent/tasks/runner.ts'
import { addHook, loadHooks, seedDefaultHooks } from './core/hooks.ts'
import { countByType, recentEvents } from './core/telemetry.ts'
import { createTenant, listTenants } from './core/tenants.ts'
import { createTask } from './core/task-model.ts'
import { listIntegrations, seedIntegrations, setIntegration } from './core/integrations.ts'
import { overrideDecision } from './agent/tasks/triage.ts'
import { pullJiraStatuses } from './core/jira-sync.ts'
import { isPaused, pauseNotifications, pausedUntil, resumeNotifications } from './core/notifications.ts'
import { loadSchedulerConfig, saveSchedulerConfig, type SchedulerConfig } from './core/scheduler-config.ts'
import { loadTriageRules, matchTriageRule, saveTriageRules } from './core/triage-rules.ts'
import { loadTriageAutonomy, saveTriageAutonomy } from './core/triage-autonomy.ts'
import { eventsForDay } from './ingest/calendar-store.ts'

function ensureAttachments(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS task_attachment (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL,
    size INTEGER NOT NULL, created_at TEXT NOT NULL)`)
}

function parseMultipartFile(body: Buffer, boundary: string): { name: string; data: Buffer } | null {
  const delimiter = Buffer.from(`--${boundary}`)
  const start = body.indexOf(delimiter)
  if (start < 0) return null
  const headerEnd = body.indexOf(Buffer.from('\r\n\r\n'), start)
  if (headerEnd < 0) return null
  const headers = body.subarray(start, headerEnd).toString('utf8')
  const match = /filename="([^"]+)"/.exec(headers)
  if (!match) return null
  const dataStart = headerEnd + 4
  const next = body.indexOf(delimiter, dataStart)
  const dataEnd = next < 0 ? body.length : next - 2
  return { name: match[1], data: body.subarray(dataStart, dataEnd) }
}

const here = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.WORKPLACE_PORT ?? 4173)
const db = openDb(process.env.WORKPLACE_DB ?? 'workplace.db')

const json = (res: any, data: unknown, code = 200) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

const all = (sql: string, ...p: unknown[]) => db.prepare(sql).all(...p)
const one = (sql: string, ...p: unknown[]) => db.prepare(sql).get(...p)

let listenerChild: ChildProcess | null = null

function overview(tenant: string) {
  const kinds = all(
    `SELECT e.kind AS kind, COUNT(*) AS n FROM extract e
     JOIN meeting m ON m.id = e.meeting_id
     WHERE m.tenant_id = ? AND e.status = 'proposed' GROUP BY e.kind ORDER BY n DESC`,
    tenant,
  )
  const byWeek = all(
    `SELECT strftime('%Y-%W', m.started_at) AS week, COUNT(*) AS n
     FROM meeting m WHERE m.tenant_id = ? GROUP BY week ORDER BY week`,
    tenant,
  )
  const totals = one(
    `SELECT
       (SELECT COUNT(*) FROM meeting WHERE tenant_id = ?) AS meetings,
       (SELECT COUNT(*) FROM segment s JOIN meeting m ON m.id = s.meeting_id WHERE m.tenant_id = ?) AS segments,
       (SELECT COUNT(*) FROM extract e JOIN meeting m ON m.id = e.meeting_id WHERE m.tenant_id = ?) AS extracts,
       (SELECT COUNT(*) FROM extract e2 JOIN meeting m2 ON m2.id = e2.meeting_id WHERE m2.tenant_id = ? AND e2.status = 'proposed') AS review`,
    tenant, tenant, tenant, tenant,
  )
  const top = all(
    `SELECT m.id, m.title, m.started_at, COUNT(e.id) AS n
     FROM meeting m LEFT JOIN extract e ON e.meeting_id = m.id
     WHERE m.tenant_id = ? GROUP BY m.id ORDER BY n DESC LIMIT 10`,
    tenant,
  )
  return { totals, kinds, byWeek, top }
}

function tree() {
  const tenants = all('SELECT id, name FROM tenant ORDER BY id')
  const projects = all(
    `SELECT p.id, p.name, p.tenant_id, p.kind, p.parent_id,
       (SELECT COUNT(*) FROM meeting m WHERE m.project_id = p.id) AS meetings
     FROM project p ORDER BY p.tenant_id, p.parent_id NULLS FIRST, p.name`,
  )
  return { tenants, projects }
}

function meetings(tenant: string, limit = 200) {
  return all(
    `SELECT m.id, m.title, m.started_at, m.ended_at, m.project_id, m.platform,
       (SELECT COUNT(*) FROM segment s WHERE s.meeting_id = m.id) AS segments,
       (SELECT COUNT(*) FROM extract e WHERE e.meeting_id = m.id) AS extracts
     FROM meeting m WHERE m.tenant_id = ?
     ORDER BY m.started_at DESC LIMIT ?`,
    tenant, limit,
  )
}

function meetingDetail(id: string) {
  const meeting = one('SELECT * FROM meeting WHERE id = ?', id) as Record<string, unknown> | undefined
  if (!meeting) return null
  const participants = meeting.participants_json
    ? JSON.parse(String(meeting.participants_json))
    : []
  const segments = all(
    `SELECT s.idx, s.speaker_raw, s.start_sec, s.text
     FROM segment s WHERE s.meeting_id = ? ORDER BY s.idx LIMIT 800`,
    id,
  )
  const extracts = all(
    `SELECT e.id, e.kind, e.confidence, e.status, json_extract(e.payload, '$.text') AS text,
            json_extract(e.payload, '$.segment_idx') AS segment_idx
     FROM extract e WHERE e.meeting_id = ? ORDER BY e.kind, e.confidence DESC`,
    id,
  )
  return { meeting, participants, segments, extracts }
}

async function handle(req: any, res: any) {
  const url = new URL(req.url, `http://localhost:${PORT}`)
  const tenant = url.searchParams.get('tenant') ?? 'develonica'

  if (url.pathname === '/api/stats') {
    const { savedStats } = await import('./core/stats.ts')
    return json(res, savedStats(db, tenant))
  }
  if (url.pathname === '/api/overview') return json(res, overview(tenant))
  if (url.pathname === '/api/tree') return json(res, tree())
  if (url.pathname === '/api/meetings') return json(res, meetings(tenant, Number(url.searchParams.get('limit') ?? 200)))
  if (url.pathname === '/api/meeting') return json(res, meetingDetail(url.searchParams.get('id') ?? ''))
  if (url.pathname === '/api/extracts') {
    const kind = url.searchParams.get('kind')
    const status = url.searchParams.get('status') ?? 'proposed'
    const rows = all(
      `SELECT e.id, e.kind, e.confidence, e.status, json_extract(e.payload, '$.text') AS text,
              m.title AS meeting, m.started_at AS started_at
       FROM extract e JOIN meeting m ON m.id = e.meeting_id
       WHERE m.tenant_id = ? AND e.status = ? AND (? IS NULL OR e.kind = ?)
       ORDER BY e.confidence DESC LIMIT 500`,
      tenant, status, kind, kind,
    )
    return json(res, rows)
  }
  if (url.pathname === '/api/identity-kinds') {
    return json(res, identityKinds(db, false))
  }
  if (url.pathname === '/api/identity-kind' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { kind, title, scope, priority, normalizer, enabled } = JSON.parse(body || '{}')
    if (kind && enabled === false) {
      setKindEnabled(db, kind, false)
      return json(res, { ok: true })
    }
    const created = addIdentityKind(db, { kind, title, scope, priority, normalizer })
    return json(res, created)
  }
  if (url.pathname === '/api/person/identity' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { personId, kind, value, scope } = JSON.parse(body || '{}')
    if (!personId || !kind || !value) return json(res, { error: 'нужны personId, kind, value' }, 400)
    addIdentity(db, personId, kind, value, scope ?? '', 'ui')
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/person') {
    const id = url.searchParams.get('id') ?? ''
    const scope = url.searchParams.get('scope') ?? 'tenant'
    const person = one('SELECT * FROM person WHERE id = ?', id)
    if (!person) return json(res, { error: 'не найден' }, 404)
    const identities = all(
      'SELECT kind, value, tenant_scope, source FROM person_identity WHERE person_id = ? ORDER BY kind',
      id,
    )
    const meetings = all(
      `SELECT m.id, m.title, m.started_at, m.tenant_id, COUNT(*) AS segments
       FROM segment s JOIN meeting m ON m.id = s.meeting_id
       WHERE s.person_id = ? AND (? = 'all' OR m.tenant_id = ?)
       GROUP BY m.id ORDER BY m.started_at DESC LIMIT 100`,
      id, scope, tenant,
    )
    const tags = all('SELECT tag, tenant_id FROM person_tag WHERE person_id = ? ORDER BY tag', id)
    const notes = all(
      `SELECT id, kind, text, tenant_id, created_at FROM person_note
       WHERE person_id = ? AND (? = 'all' OR tenant_id IS NULL OR tenant_id = ?)
       ORDER BY created_at DESC LIMIT 200`,
      id, scope, tenant,
    )
    const obligations = all(
      `SELECT o.id, o.what, o.due, o.status,
              CASE WHEN o.from_person = ? THEN 'мы' ELSE 'нам' END AS direction
       FROM obligation o WHERE o.from_person = ? OR o.to_person = ?
       ORDER BY o.due NULLS LAST, o.status LIMIT 100`,
      id, id, id,
    )
    return json(res, { person, identities, meetings, tags, notes, obligations })
  }
  if (url.pathname === '/api/person/delete' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}')
    const used = one(
      `SELECT
         (SELECT COUNT(1) FROM segment WHERE person_id = ?) AS segments,
         (SELECT COUNT(1) FROM task WHERE assignee = ?) AS tasks`,
      id, id,
    ) as { segments: number; tasks: number }
    if (used.segments + used.tasks > 0) {
      return json(res, { error: 'человек участвует во встречах или задачах', used }, 400)
    }
    for (const table of ['person_identity', 'person_tag', 'person_note', 'person_role', 'correction']) {
      try {
        const col = table === 'correction' ? 'person_id' : 'person_id'
        db.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).run(id)
      } catch {
        /* таблицы может не быть */
      }
    }
    db.prepare('DELETE FROM person WHERE id = ?').run(id)
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/person/note/remove' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}')
    db.prepare('DELETE FROM person_note WHERE id = ?').run(id)
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/person/identity/remove' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { personId, kind, value } = JSON.parse(body || '{}')
    db.prepare('DELETE FROM person_identity WHERE person_id = ? AND kind = ? AND value = ?').run(personId, kind, value)
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/connectors/remove' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}')
    db.prepare('DELETE FROM connector WHERE id = ?').run(id)
    return json(res, connectorStatus(db))
  }
  if (url.pathname === '/api/hooks/toggle' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, enabled } = JSON.parse(body || '{}')
    db.prepare('UPDATE hook SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id)
    return json(res, loadHooks(db))
  }
  if (url.pathname === '/api/person/note' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { personId, text, kind } = JSON.parse(body || '{}')
    if (!personId || !text?.trim()) return json(res, { error: 'нужны personId и text' }, 400)
    const id = `note:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    db.prepare(
      `INSERT INTO person_note(id, person_id, tenant_id, kind, text, source, created_at)
       VALUES (?, ?, ?, ?, ?, 'ui', ?)`,
    ).run(id, personId, tenant, kind === 'impression' ? 'impression' : 'fact', text.trim(), new Date().toISOString())
    return json(res, { id })
  }
  if (url.pathname === '/api/person/tag' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { personId, tag, remove } = JSON.parse(body || '{}')
    const value = String(tag ?? '').trim().toLowerCase()
    if (!personId || !value) return json(res, { error: 'нужны personId и tag' }, 400)
    if (remove) {
      db.prepare('DELETE FROM person_tag WHERE person_id = ? AND tag = ? AND tenant_id = ?').run(personId, value, tenant)
    } else {
      db.prepare('INSERT OR IGNORE INTO person_tag(person_id, tag, tenant_id) VALUES (?, ?, ?)').run(personId, value, tenant)
    }
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/duplicates') {
    const scope = url.searchParams.get('scope') ?? 'tenant'
    const tenantPersons = new Set(
      (all(
        `SELECT DISTINCT s.person_id AS id FROM segment s JOIN meeting m ON m.id = s.meeting_id
         WHERE m.tenant_id = ? AND s.person_id IS NOT NULL`,
        tenant,
      ) as { id: string }[]).map((r) => r.id),
    )
    const rows = duplicateCandidates(db)
      .filter((d) => scope === 'all' || tenantPersons.has(d.a) || tenantPersons.has(d.b))
      .map((d) => {
        const name = (pid: string) => (one('SELECT name FROM person WHERE id = ?', pid) as { name: string } | undefined)?.name ?? pid
        return { ...d, aName: name(d.a), bName: name(d.b) }
      })
    return json(res, rows)
  }
  if (url.pathname === '/api/person/merge' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { source, target } = JSON.parse(body || '{}')
    if (!source || !target) return json(res, { error: 'нужны source и target' }, 400)
    mergePersons(db, source, target)
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/people') {
    const scope = url.searchParams.get('scope') ?? 'tenant'
    const rows = scope === 'all'
      ? all(
        `SELECT p.id, p.name, p.email, p.post, p.org_domain,
                COUNT(DISTINCT s.meeting_id) AS meetings,
                MAX(m.started_at) AS last_seen
         FROM person p
         LEFT JOIN segment s ON s.person_id = p.id
         LEFT JOIN meeting m ON m.id = s.meeting_id
         WHERE p.name NOT IN ('Я', 'Собеседник', 'Спикер', 'unknown')
         GROUP BY p.id ORDER BY meetings DESC LIMIT 300`,
      )
      : all(
        `SELECT p.id, p.name, p.email, p.post, p.org_domain,
                COUNT(DISTINCT s.meeting_id) AS meetings,
                MAX(m.started_at) AS last_seen
         FROM person p
         JOIN segment s ON s.person_id = p.id
         JOIN meeting m ON m.id = s.meeting_id
         WHERE m.tenant_id = ?
           AND p.name NOT IN ('Я', 'Собеседник', 'Спикер', 'unknown')
         GROUP BY p.id ORDER BY meetings DESC LIMIT 300`,
        tenant,
      )
    return json(res, rows)
  }
  if (url.pathname === '/api/debtors') {
    return json(res, listDebtors(db, tenant, demoToday()))
  }
  if (url.pathname === '/api/debtors/notify' && req.method === 'POST') {
    try {
      return json(res, await notifyDebtors(db, tenant, demoToday()))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/tasks') {
    const status = url.searchParams.get('status')
    const project = url.searchParams.get('project')
    const rows = all(
      `SELECT t.id, t.title, t.description, t.status, t.priority, t.due, t.created_at, t.closed_at,
              t.project_id, p.name AS project, t.source_extract_id,
              (SELECT url FROM external_link l WHERE l.entity_type = 'task' AND l.entity_id = t.id LIMIT 1) AS external_url
       FROM task t LEFT JOIN project p ON p.id = t.project_id
       WHERE t.tenant_id = ?
         AND (? IS NULL OR t.status = ?)
         AND (? IS NULL OR t.project_id = ?)
       ORDER BY CASE t.status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'blocked' THEN 2 ELSE 3 END,
                CASE t.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
                t.created_at DESC
       LIMIT 500`,
      tenant, status, status, project, project,
    )
    return json(res, rows)
  }
  if (url.pathname === '/api/tasks/create' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { title, projectId, description, priority, due } = JSON.parse(body || '{}')
    if (!title?.trim()) return json(res, { error: 'нужен заголовок' }, 400)
    const id = `task:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO task(id, tenant_id, project_id, title, description, status, priority, due, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
    ).run(id, tenant, projectId ?? null, title.trim(), description ?? null, priority ?? 'normal', due ?? null, now, now)
    return json(res, { id })
  }
  if (url.pathname === '/api/tasks/status' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, status } = JSON.parse(body || '{}')
    const allowed = ['open', 'in_progress', 'blocked', 'done', 'cancelled']
    if (!allowed.includes(status)) return json(res, { error: 'неизвестный статус' }, 400)
    const now = new Date().toISOString()
    const info = db.prepare(
      `UPDATE task SET status = ?, updated_at = ?,
         closed_at = CASE WHEN ? IN ('done','cancelled') THEN ? ELSE NULL END
       WHERE id = ? AND tenant_id = ?`,
    ).run(status, now, status, now, id, tenant)
    return json(res, { ok: info.changes > 0 })
  }
  if (url.pathname === '/api/connectors') {
    return json(res, { connectors: connectorStatus(db), types: Object.values(IMPLS).map((i) => ({ type: i.type, title: i.title, capabilities: i.capabilities })) })
  }
  if (url.pathname === '/api/connectors/add' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    try {
      const { id, type, title, config } = JSON.parse(body || '{}')
      return json(res, addConnector(db, { id, type, title, config }))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 400)
    }
  }
  if (url.pathname === '/api/connectors/toggle' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, enabled } = JSON.parse(body || '{}')
    setConnectorEnabled(db, id, Boolean(enabled))
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/tasks/push' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, connector } = JSON.parse(body || '{}')
    try {
      return json(res, await pushTaskVia(db, id, connector ?? 'file'))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 400)
    }
  }
  if (url.pathname === '/api/tasks/pull' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, connector } = JSON.parse(body || '{}')
    try {
      return json(res, { status: await pullTaskVia(db, id, connector ?? 'jira') })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 400)
    }
  }
  if (url.pathname === '/api/review') {
    const rows = all(
      `SELECT m.id, m.title, m.started_at, m.platform, m.attribution_reason,
              m.suggestion_tenant, m.suggestion_reason,
              (SELECT COUNT(*) FROM segment s WHERE s.meeting_id = m.id) AS segments
       FROM meeting m WHERE m.attribution_status = 'needs_review'
       ORDER BY m.started_at DESC`,
    )
    return json(res, rows)
  }
  if (url.pathname === '/api/attribute' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { meetingId, tenantId, projectId, note } = JSON.parse(body || '{}')
    if (!meetingId || !tenantId) return json(res, { error: 'нужны meetingId и tenantId' }, 400)
    db.prepare(
      `INSERT INTO meeting_tenant_override(meeting_id, tenant_id, project_id, note, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(meeting_id) DO UPDATE SET tenant_id = excluded.tenant_id,
         project_id = excluded.project_id, note = excluded.note, created_at = excluded.created_at`,
    ).run(meetingId, tenantId, projectId ?? null, note ?? null, new Date().toISOString())
    return json(res, applyAttribution(db, meetingId))
  }
  if (url.pathname === '/api/search') {
    const q = url.searchParams.get('q') ?? ''
    if (!q.trim()) return json(res, [])
    const hits = await searchSegments(db, q, { tenantId: tenant, limit: 20, expand: url.searchParams.get('expand') === '1' })
    return json(res, hits)
  }
  if (url.pathname === '/api/extract' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, action } = JSON.parse(body || '{}')
    if (!id || !action) return json(res, { error: 'нужны id и action' }, 400)
    if (action === 'accept') acceptExtract(db, id, tenant)
    else rejectExtract(db, id, tenant)
    return json(res, { ok: true })
  }

  // агентский контур и настройки
  if (url.pathname === '/api/mail/fetch' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { limit } = JSON.parse(body || '{}')
    try {
      const { MailClient } = await import('./connectors/mail.ts')
      const { ingestInbox } = await import('./ingest/mail.ts')
      const result = await ingestInbox(db, new MailClient(), { tenantId: tenant, limit: Number(limit) || 5 })
      return json(res, result)
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/triage/run' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { limit } = JSON.parse(body || '{}')
    try {
      const { triageSignals } = await import('./agent/tasks/triage.ts')
      const result = await triageSignals(db, { tenantId: tenant, limit: Number(limit) || 3, batchSize: 3 })
      return json(res, {
        signals: result.signals,
        decisions: result.decisions.length,
        guardOverrides: result.guardOverrides,
        usage: result.usage,
      })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/avatar/status') {
    const { avatarStatus } = await import('./avatar/client.ts')
    return json(res, await avatarStatus())
  }
  if (url.pathname === '/api/avatar/start' && req.method === 'POST') {
    const { startAvatar } = await import('./avatar/client.ts')
    return json(res, await startAvatar())
  }
  if (url.pathname === '/api/avatar/stop' && req.method === 'POST') {
    const { stopAvatar } = await import('./avatar/client.ts')
    return json(res, await stopAvatar())
  }
  if (url.pathname === '/api/avatar/speak' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { text } = JSON.parse(body || '{}')
    const { avatarSpeak, avatarStatus } = await import('./avatar/client.ts')
    const status = await avatarStatus()
    if (!status.running) return json(res, { error: 'аватар не запущен' }, 400)
    return json(res, await avatarSpeak(String(text ?? '')))
  }
  if (url.pathname === '/api/avatar') return json(res, { streamUrl: (await import('./avatar/client.ts')).streamUrl() })
  if (url.pathname === '/api/scheduler') {
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const patch = JSON.parse(body || '{}') as Partial<SchedulerConfig>
      return json(res, saveSchedulerConfig(db, patch))
    }
    const lastRun: Record<string, string | null> = {}
    for (const job of ['morning', 'evening', 'queue', 'deadlines', 'weekly']) {
      lastRun[job] = (db.prepare('SELECT value FROM app_setting WHERE key = ?').get(`scheduler:${job}`) as { value: string } | undefined)?.value ?? null
    }
    return json(res, { ...loadSchedulerConfig(db), lastRun })
  }
  if (url.pathname === '/api/scheduler/run' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { job } = JSON.parse(body || '{}') as { job?: string }
    try {
      const { TelegramClient } = await import('./connectors/telegram.ts')
      const token = process.env.TELEGRAM_BOT_TOKEN ?? ''
      const chatId = (db.prepare("SELECT value FROM app_setting WHERE key = 'bot:chat'").get() as { value: string } | undefined)?.value
        ?? process.env.TELEGRAM_CHAT_ID ?? process.env.TELEGRAM_OWNER_CHAT_ID ?? ''
      if (!token || !chatId) return json(res, { error: 'нужны токен и chat id бота' }, 400)
      const client = new TelegramClient({ token })
      if (job === 'morning') {
        const { sendDigest } = await import('./api/telegram.ts')
        await sendDigest(db, client, { tenantId: tenant, chatId, date: demoToday() })
      } else if (job === 'deadlines') {
        const { dueTasks, renderDueMessage } = await import('./core/deadlines.ts')
        const message = renderDueMessage(dueTasks(db, tenant, demoToday()))
        if (message) await client.sendMessage(chatId, message)
      } else if (job === 'queue') {
        const { pickAgentTasks, runAgentTask } = await import('./agent/tasks/runner.ts')
        for (const task of pickAgentTasks(db, tenant, 3)) await runAgentTask(db, task.id)
      } else if (job === 'evening') {
        const { buildEveningSummary } = await import('./core/reports.ts')
        await client.sendMessage(chatId, await buildEveningSummary(db, tenant))
      } else if (job === 'weekly') {
        const { buildWeeklySummary } = await import('./core/reports.ts')
        await client.sendMessage(chatId, await buildWeeklySummary(db, tenant))
      } else {
        return json(res, { error: 'неизвестная задача' }, 400)
      }
      return json(res, { ok: true, job })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/agent/runs') {
    const rows = all(
      `SELECT r.task_id AS taskId, r.state, r.started_at AS startedAt, r.finished_at AS finishedAt,
              r.error, t.title
       FROM agent_run r JOIN task t ON t.id = r.task_id
       WHERE t.tenant_id = ? ORDER BY r.started_at DESC LIMIT 20`,
      tenant,
    )
    return json(res, rows)
  }
  if (url.pathname === '/api/confluence/context') {
    const q = url.searchParams.get('q') ?? ''
    if (!q.trim()) return json(res, { error: 'нужен запрос q' }, 400)
    try {
      const { tenantConfluenceContext } = await import('./agent/context.ts')
      const context = await tenantConfluenceContext(db, tenant, q)
      return json(res, { context })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/bot/settings') {
    const token = (db.prepare("SELECT value FROM app_setting WHERE key = 'bot:token'").get() as { value: string } | undefined)?.value
      ?? process.env.TELEGRAM_BOT_TOKEN ?? ''
    const chatId = (db.prepare("SELECT value FROM app_setting WHERE key = 'bot:chat'").get() as { value: string } | undefined)?.value
      ?? process.env.TELEGRAM_CHAT_ID ?? process.env.TELEGRAM_OWNER_CHAT_ID ?? ''
    return json(res, {
      tokenMasked: token ? `${token.slice(0, 6)}…${token.slice(-4)}` : '',
      hasToken: token.length > 0,
      chatId,
      source: (db.prepare("SELECT value FROM app_setting WHERE key = 'bot:token'").get() ? 'ui' : 'env'),
    })
  }
  if (url.pathname === '/api/bot/settings' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { token, chatId } = JSON.parse(body || '{}')
    if (typeof token === 'string' && token.trim().length > 0) {
      db.prepare("INSERT INTO app_setting(key, value) VALUES ('bot:token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(token.trim())
    }
    if (typeof chatId === 'string' && chatId.trim().length > 0) {
      db.prepare("INSERT INTO app_setting(key, value) VALUES ('bot:chat', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(chatId.trim())
    }
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/hooks/save' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, name, when, then, enabled } = JSON.parse(body || '{}')
    if (!id || !name) return json(res, { error: 'нужны id и name' }, 400)
    try {
      addHook(db, { id: String(id), name: String(name), when: when ?? {}, then: then ?? {}, enabled: enabled !== false })
      return json(res, loadHooks(db))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 400)
    }
  }
  if (url.pathname === '/api/tasks/attachments') {
    ensureAttachments(db)
    return json(res, all(
      'SELECT id, name, size, created_at FROM task_attachment WHERE task_id = ? ORDER BY created_at DESC',
      url.searchParams.get('taskId') ?? '',
    ))
  }
  if (url.pathname === '/api/tasks/attachment') {
    ensureAttachments(db)
    const row = one('SELECT name, path FROM task_attachment WHERE id = ?', url.searchParams.get('id') ?? '') as
      | { name: string; path: string }
      | undefined
    if (!row) return json(res, { error: 'не найден' }, 404)
    const data = readFileSync(row.path)
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`,
      'content-length': data.length,
    })
    res.end(data)
    return
  }
  if (url.pathname === '/api/tasks/attach' && req.method === 'POST') {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = Buffer.concat(chunks)
    const type = req.headers['content-type'] ?? ''
    const boundaryMatch = /boundary=(.+)$/.exec(type)
    if (!boundaryMatch) return json(res, { error: 'нужен multipart' }, 400)
    const file = parseMultipartFile(body, boundaryMatch[1])
    if (!file) return json(res, { error: 'файл не найден в форме' }, 400)
    const taskId = String(url.searchParams.get('taskId') ?? '')
    if (!taskId) return json(res, { error: 'нужен taskId' }, 400)
    ensureAttachments(db)
    const safeName = file.name.replace(/[^\w.\-а-яА-ЯёЁ ]+/g, '_').slice(0, 120)
    const dir = join(process.cwd(), 'outbox', 'attachments', taskId.replace(/[^\w.-]+/g, '_'))
    mkdirSync(dir, { recursive: true })
    const id = `att:${Date.now().toString(36)}`
    const path = join(dir, `${id}-${safeName}`)
    writeFileSync(path, file.data)
    db.prepare('INSERT INTO task_attachment(id, task_id, name, path, size, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, taskId, safeName, path, file.data.length, new Date().toISOString())
    return json(res, { ok: true, id, name: safeName, size: file.data.length })
  }
  if (url.pathname === '/api/tasks/update' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, title, due, priority, description } = JSON.parse(body || '{}')
    db.prepare(
      `UPDATE task SET title = COALESCE(?, title), due = COALESCE(?, due), priority = COALESCE(?, priority),
         description = COALESCE(?, description) WHERE id = ? AND tenant_id = ?`,
    ).run(title ?? null, due ?? null, priority ?? null, description ?? null, id, tenant)
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/tasks/delete' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}')
    ensureAttachments(db)
    const files = db.prepare('SELECT path FROM task_attachment WHERE task_id = ?').all(id) as { path: string }[]
    for (const file of files) {
      try {
        unlinkSync(file.path)
      } catch {
        /* файла уже нет */
      }
    }
    db.prepare('DELETE FROM task_attachment WHERE task_id = ?').run(id)
    db.prepare("DELETE FROM external_link WHERE entity_type = 'task' AND entity_id = ?").run(id)
    db.prepare('DELETE FROM agent_run WHERE task_id = ?').run(id)
    db.prepare('DELETE FROM task WHERE id = ? AND tenant_id = ?').run(id, tenant)
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/integrations/delete' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { kind, system } = JSON.parse(body || '{}')
    db.prepare('DELETE FROM tenant_integration WHERE tenant_id = ? AND kind = ? AND system = ?').run(tenant, kind, system)
    return json(res, listIntegrations(db, tenant))
  }
  if (url.pathname === '/api/integrations/toggle' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { kind, system, enabled } = JSON.parse(body || '{}')
    db.prepare('UPDATE tenant_integration SET enabled = ? WHERE tenant_id = ? AND kind = ? AND system = ?')
      .run(enabled ? 1 : 0, tenant, kind, system)
    return json(res, listIntegrations(db, tenant))
  }
  if (url.pathname === '/api/person/create' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { name, email } = JSON.parse(body || '{}')
    if (!name?.trim()) return json(res, { error: 'нужно имя' }, 400)
    const id = `person:ui:${Date.now().toString(36)}`
    db.prepare('INSERT INTO person(id, name, email) VALUES (?, ?, ?)').run(id, name.trim(), email ?? null)
    if (email) addIdentity(db, id, 'email', email, '', 'ui')
    return json(res, { id })
  }
  if (url.pathname === '/api/learning/instructions') {
    const { listInstructions, addInstruction } = await import('./agent/learning.ts')
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const { text } = JSON.parse(body || '{}') as { text?: string }
      if (!text?.trim()) return json(res, { error: 'нужен текст' }, 400)
      addInstruction(db, tenant, text, 'admin')
      return json(res, listInstructions(db, tenant))
    }
    return json(res, listInstructions(db, tenant))
  }
  if (url.pathname === '/api/learning/instructions/delete' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}') as { id?: string }
    if (!id) return json(res, { error: 'нужен id' }, 400)
    const { deleteInstruction, listInstructions } = await import('./agent/learning.ts')
    deleteInstruction(db, tenant, id)
    return json(res, listInstructions(db, tenant))
  }
  if (url.pathname === '/api/learning/rules' && req.method === 'GET') {
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS learned_triage_rule (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, subject TEXT NOT NULL,
        author TEXT, action TEXT NOT NULL, decision_id TEXT, created_at TEXT NOT NULL
      )`)
      const rows = db.prepare(
        'SELECT id, subject, author, action, decision_id, created_at FROM learned_triage_rule WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 100',
      ).all(tenant)
      return json(res, rows)
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/learning/corrections') {
    try {
      const rows = all(
        'SELECT id, kind, before, after, note, created_at FROM correction WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 100',
        tenant,
      )
      return json(res, rows)
    } catch {
      return json(res, [])
    }
  }
  if (url.pathname === '/api/learning/reset' && req.method === 'POST') {
    try {
      db.prepare('DELETE FROM correction WHERE tenant_id = ?').run(tenant)
    } catch {
      /* таблицы нет */
    }
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/connectors/test' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}')
    const connectors = connectorStatus(db)
    const connector = connectors.find((c) => c.id === id)
    return connector ? json(res, connector) : json(res, { error: 'коннектор не найден' }, 404)
  }
  if (url.pathname === '/api/calendar/create' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { summary, start, end } = JSON.parse(body || '{}')
    if (!summary || !start) return json(res, { error: 'нужны summary и start' }, 400)
    const localId = `manual:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
    let external: { id?: string; uid?: string } | undefined
    let externalError = ''
    try {
      const { createEvent } = await import('./connectors/yandex.ts')
      external = await createEvent({ summary, start, end: end ?? start, description: 'создано из админки', location: DION_ROOM_URL }) as { id?: string; uid?: string }
    } catch (e) {
      externalError = e instanceof Error ? e.message : String(e)
    }
    try {
      db.prepare(`INSERT OR REPLACE INTO calendar_event(id, tenant_id, uid, summary, start_at, end_at, categories, organizer, attendees, recurring, link, imported_at)
        VALUES (?, ?, ?, ?, ?, ?, 'manual', 'Руководитель', '', 0, ?, ?)`)
        .run(localId, tenant, external?.uid ?? external?.id ?? localId, summary, start, end ?? start, DION_ROOM_URL, new Date().toISOString())
      return json(res, { ok: true, id: localId, externalId: external?.id ?? null, externalError: externalError || null })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/outbox/compose' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { subject, text } = JSON.parse(body || '{}')
    if (!subject?.trim()) return json(res, { error: 'нужна тема' }, 400)
    const id = `outbox:manual:${Date.now().toString(36)}`
    db.prepare(
      `INSERT INTO outbox(id, tenant_id, kind, subject, body, status, created_at) VALUES (?, ?, 'manual', ?, ?, 'draft', ?)`,
    ).run(id, tenant, subject.trim(), text ?? '', new Date().toISOString())
    return json(res, { ok: true, id })
  }
  if (url.pathname === '/api/integrations') return json(res, listIntegrations(db, tenant))
  if (url.pathname === '/api/integrations/set' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { kind, system, baseUrl, target, enabled } = JSON.parse(body || '{}')
    if (!kind || !system || !baseUrl) return json(res, { error: 'нужны kind, system, baseUrl' }, 400)
    setIntegration(db, { tenantId: tenant, kind, system, baseUrl, target: target ?? null, enabled })
    return json(res, listIntegrations(db, tenant))
  }
  if (url.pathname === '/api/integrations/seed' && req.method === 'POST') {
    seedIntegrations(db)
    return json(res, listIntegrations(db, tenant))
  }
  if (url.pathname === '/api/triage/rules') {
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const { rules } = JSON.parse(body || '{}')
      if (!Array.isArray(rules)) return json(res, { error: 'нужен массив rules' }, 400)
      return json(res, { rules: saveTriageRules(db, rules) })
    }
    return json(res, { rules: loadTriageRules(db) })
  }
  if (url.pathname === '/api/triage/autonomy') {
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      return json(res, saveTriageAutonomy(db, JSON.parse(body || '{}')))
    }
    return json(res, loadTriageAutonomy(db))
  }
  if (url.pathname === '/api/triage/check' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { subject, text } = JSON.parse(body || '{}')
    const rules = loadTriageRules(db)
    const rule = matchTriageRule(`${subject ?? ''}\n${text ?? ''}`, rules)
    return json(res, {
      matched: rule ? { id: rule.id, title: rule.title, action: rule.action, reason: rule.reason } : null,
      wouldBe: rule ? rule.action : 'решает модель',
    })
  }
  if (url.pathname === '/api/triage/list') {
    return json(res, all(
      `SELECT d.id, d.action, d.reason, d.sensitive, s.subject FROM triage_decision d
       JOIN source_signal s ON s.id = d.signal_id
       WHERE d.tenant_id = ? AND d.status = 'proposed' ORDER BY d.created_at DESC LIMIT 50`,
      tenant,
    ))
  }
  if (url.pathname === '/api/triage/override' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { decisionId, action, note } = JSON.parse(body || '{}')
    try {
      return json(res, overrideDecision(db, { decisionId, tenantId: tenant, newAction: action, note }))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 400)
    }
  }
  if (url.pathname === '/api/jira/pull' && req.method === 'POST') {
    const { DevelonicaRest } = await import('./connectors/develonica-rest.ts')
    const rest = new DevelonicaRest({ host: 'jira' })
    const result = await pullJiraStatuses(db, {
      tenantId: tenant,
      fetchIssue: async (key) => {
        const issue = (await rest.request(`/rest/api/2/issue/${key}?fields=status`)) as { fields: { status: { name: string } } }
        return { status: issue.fields.status.name }
      },
    })
    return json(res, result)
  }
  if (url.pathname === '/api/outbox') {
    return json(res, all('SELECT id, subject, status, created_at, length(body) AS len FROM outbox WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 50', tenant))
  }
  if (url.pathname === '/api/outbox/send' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, to } = JSON.parse(body || '{}')
    const row = one('SELECT subject, body FROM outbox WHERE id = ? AND tenant_id = ?', id, tenant) as
      | { subject: string; body: string }
      | undefined
    if (!row) return json(res, { error: 'письмо не найдено' }, 400)
    try {
      const { MailClient } = await import('./connectors/mail.ts')
      const client = new MailClient()
      const result = await client.sendMail({ to: to ?? process.env.OUTBOX_TO ?? 'ivan.kotelnikov@develonica.ru', subject: row.subject, body: row.body })
      db.prepare("UPDATE outbox SET status = 'sent' WHERE id = ?").run(id)
      return json(res, result)
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/atlassian/import/jira' && req.method === 'POST') {
    try {
      const { jiraSearch } = await import('./connectors/atlassian-cloud.ts')
      const result = await jiraSearch('project = KAN ORDER BY created DESC', 50) as {
        issues?: { key: string; fields: { summary: string; status?: { name?: string }; assignee?: { displayName?: string }; duedate?: string; priority?: { name?: string }; project?: { key?: string } } }[]
      }
      const now = new Date().toISOString()
      const statusMap: Record<string, string> = { 'To Do': 'todo', 'In Progress': 'in_progress', 'In Review': 'review', 'Done': 'done' }
      let imported = 0
      for (const issue of result.issues ?? []) {
        const f = issue.fields
        const status = statusMap[f.status?.name ?? ''] ?? 'todo'
        db.prepare(
          `INSERT OR REPLACE INTO task(id, tenant_id, project_id, title, status, kind, executor, priority, assignee_name, due, description, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'own', 'human', 'normal', ?, ?, ?, ?, ?)`,
        ).run(`jira:${issue.key}`, tenant, null, f.summary, status, f.assignee?.displayName ?? null, f.duedate ?? null, `Jira ${issue.key}`, now, now)
        db.prepare(
          `INSERT OR REPLACE INTO external_link(entity_type, entity_id, system, external_id, url, synced_at)
           VALUES ('task', ?, 'jira', ?, ?, ?)`,
        ).run(`jira:${issue.key}`, issue.key, `${process.env.ATLASSIAN_BASE ?? ''}/browse/${issue.key}`, now)
        imported++
      }
      return json(res, { ok: true, fetched: result.issues?.length ?? 0, imported })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/atlassian/confluence/publish' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}') as { id?: string }
    if (!id) return json(res, { error: 'нужен id протокола' }, 400)
    try {
      const { publishProtocolToConfluence } = await import('./connectors/confluence.ts')
      return json(res, { ok: true, ...(await publishProtocolToConfluence(db, id, tenant)) })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }

  if (url.pathname === '/api/atlassian/confluence/seed-protocols' && req.method === 'POST') {
    try {
      const cfg = process.env
      const base = (cfg.ATLASSIAN_CONFLUENCE_BASE ?? '').replace(/\/+$/, '')
      const space = cfg.ATLASSIAN_CONFLUENCE_SPACE ?? 'OOP'
      const auth = Buffer.from(`${cfg.ATLASSIAN_USER}:${cfg.ATLASSIAN_TOKEN}`).toString('base64')
      const curl = (await import('node:child_process')).execFileSync
      const api = (path: string, body?: unknown) => {
        const args = ['-sS', '--max-time', '40', '-X', body ? 'POST' : 'GET', '-H', `authorization: Basic ${auth}`, '-H', 'accept: application/json']
        if (cfg.ATLASSIAN_PROXY) args.push('--proxy', cfg.ATLASSIAN_PROXY)
        if (body) args.push('-H', 'content-type: application/json', '--data-binary', JSON.stringify(body))
        args.push(`${base}${path}`)
        const out = curl('curl', args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })
        return JSON.parse(out) as Record<string, unknown>
      }
      const protocols = all('SELECT id, summary FROM protocol WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 20', tenant) as { id: string; summary: string }[]
      const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      let created = 0
      let skipped = 0
      for (const p of protocols) {
        const title = p.summary.split('\n')[0].slice(0, 180).trim() || `Протокол ${p.id}`
        const existing = api(`/rest/api/content?spaceKey=${encodeURIComponent(space)}&title=${encodeURIComponent(title)}&limit=1`) as { results?: unknown[] }
        if (existing.results?.length) { skipped++; continue }
        api('/rest/api/content', {
          type: 'page',
          title,
          space: { key: space },
          body: { storage: { value: `<p>${escape(p.summary.slice(0, 12000)).replace(/\n/g, '</p><p>')}</p>`, representation: 'storage' } },
        })
        created++
      }
      return json(res, { ok: true, total: protocols.length, created, skipped })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/atlassian/push/tasks' && req.method === 'POST') {
    try {
      const { jiraCreateIssue, jiraTransition } = await import('./connectors/atlassian-cloud.ts')
      const tasks = all(
        `SELECT t.id, t.title, t.status, t.description FROM task t
         JOIN external_link l ON l.entity_id = t.id AND l.entity_type = 'task' AND l.system = 'jira'
         WHERE t.tenant_id = ? ORDER BY t.id`,
        tenant,
      ) as { id: string; title: string; status: string; description: string | null }[]
      const statusName: Record<string, string> = {
        todo: 'К выполнению', open: 'К выполнению', in_progress: 'В работе',
        review: 'В работе', done: 'Готово', cancelled: 'Готово',
      }
      let created = 0
      let transitioned = 0
      const failed: string[] = []
      for (const task of tasks) {
        const link = one("SELECT external_id FROM external_link WHERE entity_type = 'task' AND entity_id = ? AND system = 'jira'", task.id) as { external_id: string } | undefined
        try {
          if (!link) {
            const issue = await jiraCreateIssue({ summary: task.title, description: task.description ?? undefined })
            db.prepare(
              "INSERT OR REPLACE INTO external_link(entity_type, entity_id, system, external_id, url, synced_at) VALUES ('task', ?, 'jira', ?, ?, ?)",
            ).run(task.id, issue.key, `${process.env.ATLASSIAN_BASE ?? ''}/browse/${issue.key}`, new Date().toISOString())
            created++
          } else if (statusName[task.status]) {
            if (await jiraTransition(link.external_id, statusName[task.status])) transitioned++
          }
        } catch (e) {
          failed.push(`${task.id}: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      return json(res, { ok: true, total: tasks.length, created, transitioned, failed })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/atlassian/status') {
    try {
      const { atlassianConfig, atlassianMyself, jiraProjects, confluencePages } = await import('./connectors/atlassian-cloud.ts')
      const me = await atlassianMyself()
      const projects = await jiraProjects()
      const pages = await confluencePages(10)
      return json(res, { configured: true, config: atlassianConfig(), me, projects: projects.values ?? [], pages: pages.size ?? pages.results?.length ?? 0 })
    } catch (e) {
      return json(res, { configured: Boolean(process.env.ATLASSIAN_TOKEN), error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/atlassian/jira/search' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { jql, limit } = JSON.parse(body || '{}') as { jql?: string; limit?: number }
    if (!jql) return json(res, { error: 'нужен jql' }, 400)
    try {
      const { jiraSearch } = await import('./connectors/atlassian-cloud.ts')
      return json(res, await jiraSearch(jql, limit ?? 20))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/atlassian/confluence/search') {
    const query = url.searchParams.get('query') ?? ''
    if (!query) return json(res, { error: 'нужен query' }, 400)
    try {
      const { confluenceSearch } = await import('./connectors/atlassian-cloud.ts')
      return json(res, await confluenceSearch(query))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/yandex/status') {
    try {
      const { describeYandexConfig, checkYandex } = await import('./connectors/yandex.ts')
      return json(res, { ...describeYandexConfig(), check: checkYandex() })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/yandex/mail/sync' && req.method === 'POST') {
    try {
      const result = await syncMailbox(db, tenant)
      return json(res, { ok: true, ...result })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/yandex/mail/send' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { to, subject, body: text } = JSON.parse(body || '{}') as { to?: string; subject?: string; body?: string }
    if (!to || !subject) return json(res, { error: 'нужны to и subject' }, 400)
    try {
      const { sendMail } = await import('./connectors/yandex.ts')
      return json(res, sendMail({ to, subject, body: text ?? '' }))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/yandex/calendar/sync' && req.method === 'POST') {
    try {
      const { listCalendar } = await import('./connectors/yandex.ts')
      const { importCalendarEvents } = await import('./ingest/calendar-store.ts')
      const now = new Date()
      const from = new Date(now.getTime() - 7 * 86_400_000).toISOString()
      const to = new Date(now.getTime() + 60 * 86_400_000).toISOString()
      const result = listCalendar({ from, to, limit: 500 })
      const mapped = result.events.map((e) => ({
        uid: e.uid,
        summary: e.summary,
        start: e.start,
        end: e.end,
        categories: [],
        organizer: e.organizer ?? undefined,
        attendees: e.attendees,
        recurring: e.recurring,
      }))
      const imported = importCalendarEvents(db, mapped, tenant)
      return json(res, { ok: true, fetched: result.events.length, ...imported })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/yandex/calendar/create' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { summary, start, end, description } = JSON.parse(body || '{}') as { summary?: string; start?: string; end?: string; description?: string }
    if (!summary || !start || !end) return json(res, { error: 'нужны summary, start, end' }, 400)
    try {
      const { createEvent } = await import('./connectors/yandex.ts')
      return json(res, createEvent({ summary, start, end, description }))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/graph/status') {
    const { graphConfigured, graphMe } = await import('./connectors/graph.ts')
    if (!graphConfigured()) return json(res, { configured: false })
    try {
      return json(res, { configured: true, me: await graphMe() })
    } catch (e) {
      return json(res, { configured: true, error: e instanceof Error ? e.message : String(e) })
    }
  }
  if (url.pathname === '/api/graph/sync-mail' && req.method === 'POST') {
    try {
      const { listMessages } = await import('./connectors/graph.ts')
      const { storeSignal } = await import('./ingest/signals.ts')
      const { ensureTriageTable } = await import('./agent/tasks/triage.ts')
      ensureTriageTable(db)
      const messages = await listMessages(30)
      let added = 0
      for (const m of messages) {
        const author = m.from?.emailAddress ? `${m.from.emailAddress.name ?? ''} <${m.from.emailAddress.address ?? ''}>` : ''
        const signal = storeSignal(db, {
          channel: 'mail',
          externalId: m.id,
          tenantId: tenant,
          author,
          subject: m.subject ?? '',
          body: m.bodyPreview ?? '',
          receivedAt: m.receivedDateTime ?? null,
        })
        if (!signal.isNew) continue
        added++
        db.prepare(
          `INSERT INTO triage_decision(id, signal_id, tenant_id, action, assignee, reason, sensitive, rule_id, source, status, created_at)
           VALUES (?, ?, ?, 'спросить_руководителя', NULL, 'новое письмо из Outlook', 0, NULL, 'graph', 'proposed', ?)
           ON CONFLICT(signal_id) DO NOTHING`,
        ).run(`triage:${signal.id.slice(-16)}`, signal.id, tenant, new Date().toISOString())
      }
      return json(res, { ok: true, fetched: messages.length, added })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/graph/sync-calendar' && req.method === 'POST') {
    try {
      const { listCalendar } = await import('./connectors/graph.ts')
      const { importCalendarEvents } = await import('./ingest/calendar-store.ts')
      const now = new Date()
      const from = new Date(now.getTime() - 7 * 86_400_000).toISOString()
      const to = new Date(now.getTime() + 30 * 86_400_000).toISOString()
      const events = await listCalendar(from, to)
      const mapped = events.map((e) => ({
        uid: e.id,
        summary: e.subject,
        start: e.start.dateTime,
        end: e.end.dateTime,
        categories: [],
        organizer: e.organizer?.emailAddress?.address,
        attendees: (e.attendees ?? []).map((a) => a.emailAddress?.address ?? '').filter(Boolean),
        recurring: false,
      }))
      const imported = importCalendarEvents(db, mapped, tenant)
      return json(res, { ok: true, fetched: events.length, ...imported })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/graph/publish-calendar' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { from, to } = JSON.parse(body || '{}') as { from?: string; to?: string }
    try {
      const { listCalendar, createCalendarEvent } = await import('./connectors/graph.ts')
      const start = from ?? '2026-12-01T00:00:00'
      const end = to ?? '2026-12-31T23:59:59'
      const rows = all(
        'SELECT summary, start_at, end_at FROM calendar_event WHERE tenant_id = ? AND start_at >= ? AND start_at <= ?',
        tenant, new Date(start).toISOString(), new Date(end).toISOString(),
      ) as { summary: string; start_at: string; end_at: string }[]
      const existing = await listCalendar(start, end)
      const keys = new Set(existing.map((e) => `${e.subject}|${e.start.dateTime.slice(0, 16)}`))
      let created = 0
      for (const row of rows) {
        const key = `${row.summary}|${row.start_at.slice(0, 16)}`
        if (keys.has(key)) continue
        await createCalendarEvent({ subject: row.summary, start: row.start_at, end: row.end_at })
        created++
      }
      return json(res, { ok: true, total: rows.length, created, skipped: rows.length - created })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/chat' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { text, chatId } = JSON.parse(body || '{}') as { text?: string; chatId?: string }
    if (!text?.trim()) return json(res, { error: 'нужен текст' }, 400)
    const session = chatId || 'web'
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS chat_message (
        id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, chat_id TEXT NOT NULL,
        role TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL
      )`)
      const history = (db.prepare(
        'SELECT role, text FROM chat_message WHERE tenant_id = ? AND chat_id = ? ORDER BY id DESC LIMIT 8',
      ).all(tenant, session) as { role: string; text: string }[]).reverse()
      db.prepare('INSERT INTO chat_message(tenant_id, chat_id, role, text, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(tenant, session, 'user', text.slice(0, 2000), new Date().toISOString())
      const { buildChatPrompt } = await import('./api/telegram.ts')
      const { chatWithAgent } = await import('./agent/chat.ts')
      const result = await chatWithAgent(process.env.WORKPLACE_DB ?? 'workplace.db', tenant, buildChatPrompt(history, text))
      db.prepare('INSERT INTO chat_message(tenant_id, chat_id, role, text, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(tenant, session, 'assistant', result.answer.slice(0, 2000), new Date().toISOString())
      return json(res, result)
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/avatar/answer' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const payload = JSON.parse(body || '{}') as {
      question?: string; context?: string; tenantId?: string; projectId?: string; speak?: boolean
    }
    const question = payload.question?.trim()
    if (!question) return json(res, { error: 'нужен вопрос' }, 400)
    const withContext = payload.context
      ? `Вопрос из встречи: ${question}\n\nПоследние реплики встречи:\n${payload.context.slice(0, 2000)}`
      : question
    const tenantId = payload.tenantId || url.searchParams.get('tenant') || 'develonica'
    // Вопросы про встречи отвечаем детерминированно по живому календарю, чтобы не зависеть от выбора инструмента моделью.
    if (/(встреч|календар|созвон|митинг)/iu.test(question)) {
      try {
        const now = new Date()
        const moscow = (d: Date) => new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
        }).format(d)
        const shift = /вчера/iu.test(question) ? -1 : /завтра/iu.test(question) ? 1 : 0
        const date = moscow(new Date(now.getTime() + shift * 86_400_000))
        let events: { summary: string; start: string; end: string }[] = []
        let source = 'ews'
        try {
          const { CalendarEwsClient } = await import('./connectors/calendar-ews.ts')
          const live = await new CalendarEwsClient().fetchEvents(2, 1)
          events = live
            .filter((e) => moscow(new Date(e.start)) === date)
            .map((e) => ({ summary: e.summary, start: e.start, end: e.end }))
        } catch {
          source = 'db'
          const { eventsForDay } = await import('./ingest/calendar-store.ts')
          events = eventsForDay(db, tenantId, date).map((e) => ({ summary: e.summary, start: e.start, end: e.end }))
        }
        const recorded = all(
          "SELECT title, started_at FROM meeting WHERE tenant_id = ? AND substr(started_at,1,10) = ? ORDER BY started_at LIMIT 20",
          tenantId, date,
        ) as { title: string; started_at: string }[]
        const time = (iso: string) => new Date(iso).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' })
        const label = shift < 0 ? 'Вчера' : shift > 0 ? 'Завтра' : 'Сегодня'
        const parts: string[] = []
        parts.push(events.length
          ? `${label} (${date}) в календаре: ${events.map((e) => `${time(e.start)} ${e.summary}`).join(', ')}.`
          : `${label} (${date}) в календаре встреч нет.`)
        if (recorded.length) parts.push(`Записанные встречи: ${recorded.map((m) => `${m.started_at.slice(11, 16)} ${m.title}`).join(', ')}.`)
        const answer = parts.join(' ')
        let spoken = false
        if (payload.speak !== false) {
          const { avatarSpeak } = await import('./avatar/client.ts')
          spoken = (await avatarSpeak(answer)).ok
        }
        return json(res, { answer, tenantId, projectId: payload.projectId ?? null, spoken, source })
      } catch {
        /* не получилось детерминированно — отвечаем через агента */
      }
    }
    try {
      const { chatWithAgent } = await import('./agent/chat.ts')
      const result = await chatWithAgent(process.env.WORKPLACE_DB ?? 'workplace.db', tenantId, withContext, {
        projectId: payload.projectId || undefined,
        spoken: true,
        maxTurns: 6,
      })
      let spoken = false
      let speakError: string | undefined
      if (payload.speak !== false) {
        const { avatarSpeak } = await import('./avatar/client.ts')
        const said = await avatarSpeak(result.answer)
        spoken = said.ok
        speakError = said.error
      }
      return json(res, { answer: result.answer, tenantId, projectId: payload.projectId ?? null, spoken, speakError })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/calendar/invites/scan' && req.method === 'POST') {
    try {
      const { CalendarEwsClient } = await import('./connectors/calendar-ews.ts')
      const { scanInvites } = await import('./core/calendar-invites.ts')
      const events = await new CalendarEwsClient().fetchEvents(7)
      const owner = process.env.CALENDAR_OWNER_EMAIL ?? process.env.OUTBOX_TO ?? 'ivan.kotelnikov@develonica.ru'
      const scanned = scanInvites(db, tenant, events, owner)
      const { loadCalendarAutonomy, autoRespondInvites } = await import('./core/calendar-autonomy.ts')
      const auto = await autoRespondInvites(db, scanned.items, loadCalendarAutonomy(db))
      return json(res, { ...scanned, auto })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/calendar/autonomy') {
    const { loadCalendarAutonomy, saveCalendarAutonomy } = await import('./core/calendar-autonomy.ts')
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      return json(res, saveCalendarAutonomy(db, JSON.parse(body || '{}')))
    }
    return json(res, loadCalendarAutonomy(db))
  }
  if (url.pathname === '/api/calendar/invites') {
    const { ensureInviteColumns } = await import('./core/calendar-invites.ts')
    ensureInviteColumns(db)
    const rows = all(
      `SELECT d.id, d.action, d.reason, d.status, d.proposed_start, d.proposed_end,
              s.subject, s.author, s.external_id, s.received_at
       FROM triage_decision d JOIN source_signal s ON s.id = d.signal_id
       WHERE d.tenant_id = ? AND d.source = 'calendar' AND d.status = 'proposed'
       ORDER BY d.created_at DESC LIMIT 20`,
      tenant,
    )
    return json(res, rows)
  }
  if (url.pathname === '/api/calendar/invites/respond' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const payload = JSON.parse(body || '{}') as {
      decisionId?: string; action?: 'accept' | 'decline' | 'tentative'; useProposed?: boolean; comment?: string
    }
    if (!payload.decisionId || !payload.action) return json(res, { error: 'нужны decisionId и action' }, 400)
    const row = one(
      `SELECT d.id, d.proposed_start, d.proposed_end, s.external_id
       FROM triage_decision d JOIN source_signal s ON s.id = d.signal_id
       WHERE d.id = ? AND d.tenant_id = ?`,
      payload.decisionId, tenant,
    ) as { id: string; proposed_start: string | null; proposed_end: string | null; external_id: string } | undefined
    if (!row) return json(res, { error: 'решение не найдено' }, 404)
    const uid = row.external_id.replace(/^invite:/, '').replace(/:[^:]*$/, '')
    try {
      const { CalendarEwsClient } = await import('./connectors/calendar-ews.ts')
      const proposed = payload.useProposed && row.proposed_start && row.proposed_end
        ? { proposedStart: row.proposed_start, proposedEnd: row.proposed_end }
        : {}
      const result = await new CalendarEwsClient().respond({ uid, action: payload.action, ...proposed, comment: payload.comment })
      db.prepare("UPDATE triage_decision SET status = 'approved' WHERE id = ?").run(row.id)
      logEvent(db, 'calendar.invite_responded', { type: 'signal', id: row.id }, { action: payload.action })
      return json(res, result)
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/avatar/scope') {
    const title = url.searchParams.get('title') ?? ''
    const link = url.searchParams.get('link') ?? ''
    if (link) {
      try {
        const { calendarMatchForMeeting } = await import('./attribution.ts')
        const { ensureCalendarTable } = await import('./ingest/calendar-store.ts')
        ensureCalendarTable(db)
        const match = calendarMatchForMeeting(db, null, [], title, link)
        if (match) return json(res, { tenantId: match.tenantId, projectId: match.projectId, source: 'calendar-link' })
      } catch {
        /* календарь ещё не заведён — идём по названию */
      }
    }
    const configPath = join(process.cwd(), 'config', 'avatar-scope.json')
    if (existsSync(configPath)) {
      try {
        const rules = JSON.parse(readFileSync(configPath, 'utf8')) as { match?: string; tenant?: string; project?: string }[]
        const rule = rules.find((r) => r.match && title && new RegExp(r.match, 'iu').test(title))
        if (rule) return json(res, { tenantId: rule.tenant ?? 'develonica', projectId: rule.project ?? null, source: 'config' })
      } catch {
        /* битый конфиг — идём дальше */
      }
    }
    const byTitle = title
      ? one('SELECT tenant_id, project_id FROM meeting WHERE title LIKE ? ORDER BY started_at DESC LIMIT 1', `%${title}%`) as
        | { tenant_id: string; project_id: string | null }
        | undefined
      : undefined
    if (byTitle) return json(res, { tenantId: byTitle.tenant_id, projectId: byTitle.project_id, source: 'meeting' })
    return json(res, { tenantId: tenant, projectId: null, source: 'default' })
  }
  if (url.pathname === '/api/avatar/listen/status') {
    return json(res, { running: Boolean(listenerChild) })
  }
  if (url.pathname === '/api/avatar/listen/start' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const payload = JSON.parse(body || '{}') as { projectId?: string; tenantId?: string; dir?: string }
    if (listenerChild) return json(res, { ok: true, already: true })
    const logPath = join(process.cwd(), 'data', 'avatar-listener.log')
    mkdirSync(dirname(logPath), { recursive: true })
    const args = [join(process.cwd(), 'scripts', 'avatar-listener.ts'), '--tenant', payload.tenantId || tenant]
    if (payload.projectId) args.push('--project', payload.projectId)
    if (payload.dir) args.push('--dir', payload.dir)
    listenerChild = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: { ...process.env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    listenerChild.stdout?.on('data', (c: Buffer) => appendFileSync(logPath, c))
    listenerChild.stderr?.on('data', (c: Buffer) => appendFileSync(logPath, c))
    listenerChild.on('exit', () => { listenerChild = null })
    return json(res, { ok: true, log: logPath })
  }
  if (url.pathname === '/api/avatar/listen/stop' && req.method === 'POST') {
    if (listenerChild) {
      listenerChild.kill()
      listenerChild = null
    }
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/protocol/followups/summary' && req.method === 'GET') {
    const id = url.searchParams.get('id') ?? ''
    if (!id) return json(res, { error: 'нужен id протокола' }, 400)
    const { summaryForProtocol } = await import('./core/followups.ts')
    return json(res, { text: summaryForProtocol(db, id, tenant) })
  }
  if (url.pathname === '/api/protocol/followups/remind' && req.method === 'POST') {
    try {
      const { TelegramClient } = await import('./connectors/telegram.ts')
      const token = process.env.TELEGRAM_BOT_TOKEN ?? ''
      const chatId = (db.prepare("SELECT value FROM app_setting WHERE key = 'followup:demo_chat'").get() as { value: string } | undefined)?.value
        ?? process.env.TELEGRAM_CHAT_ID ?? ''
      if (!token || !chatId) return json(res, { error: 'нужны токен и chat id' }, 400)
      const today = demoToday()
      const rows = db.prepare(
        `SELECT t.id, t.title, t.assignee_name, t.due, f.role FROM task t
         LEFT JOIN protocol_followup f ON f.task_id = t.id
         WHERE t.tenant_id = ? AND t.status NOT IN ('done','cancelled') AND t.source_protocol_id IS NOT NULL
           AND t.due IS NOT NULL AND substr(t.due, 1, 10) <= ?
         ORDER BY t.due ASC LIMIT 20`,
      ).all(tenant, today) as { id: string; title: string; assignee_name: string | null; due: string; role: string | null }[]
      const client = new TelegramClient({ token })
      for (const row of rows) {
        await client.sendMessage(chatId, `Напоминание${row.role ? ` для ${row.role}` : ''}: ${row.title}\nСрок: ${row.due.slice(8, 10)}.${row.due.slice(5, 7)}`)
      }
      return json(res, { ok: true, sent: rows.length })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/protocol/followups/send' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}') as { id?: string }
    if (!id) return json(res, { error: 'нужен id протокола' }, 400)
    try {
      const { TelegramClient } = await import('./connectors/telegram.ts')
      const { sendFollowupCards } = await import('./api/telegram.ts')
      const token = process.env.TELEGRAM_BOT_TOKEN ?? ''
      const chatId = (db.prepare("SELECT value FROM app_setting WHERE key = 'followup:demo_chat'").get() as { value: string } | undefined)?.value
        ?? (db.prepare("SELECT value FROM app_setting WHERE key = 'bot:chat'").get() as { value: string } | undefined)?.value
        ?? process.env.TELEGRAM_CHAT_ID ?? process.env.TELEGRAM_OWNER_CHAT_ID ?? ''
      if (!token || !chatId) return json(res, { error: 'нужны токен и chat id' }, 400)
      const client = new TelegramClient({ token })
      return json(res, await sendFollowupCards(db, client, { protocolId: id, tenantId: tenant, chatId }))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/protocol/send' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}') as { id?: string }
    if (!id) return json(res, { error: 'нужен id' }, 400)
    try {
      const { TelegramClient } = await import('./connectors/telegram.ts')
      const { sendProtocol } = await import('./api/telegram.ts')
      const token = process.env.TELEGRAM_BOT_TOKEN ?? ''
      const chatId = (db.prepare("SELECT value FROM app_setting WHERE key = 'bot:chat'").get() as { value: string } | undefined)?.value
        ?? process.env.TELEGRAM_CHAT_ID ?? process.env.TELEGRAM_OWNER_CHAT_ID ?? ''
      if (!token || !chatId) return json(res, { error: 'нужны токен и chat id бота' }, 400)
      const client = new TelegramClient({ token })
      return json(res, await sendProtocol(db, client, { protocolId: id, chatId }))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/protocol/autosend') {
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const { enabled } = JSON.parse(body || '{}') as { enabled?: boolean }
      const value = enabled ? '1' : '0'
      db.prepare("INSERT INTO app_setting(key, value) VALUES ('protocol_mail_autosend', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(value)
      return json(res, { enabled: Boolean(enabled) })
    }
    const row = db.prepare("SELECT value FROM app_setting WHERE key = 'protocol_mail_autosend'").get() as { value: string } | undefined
    return json(res, { enabled: row?.value === '1' })
  }
  if (url.pathname === '/api/protocol/steps') {
    const id = url.searchParams.get('id') ?? ''
    const protocol = one('SELECT id, meeting_id, payload FROM protocol WHERE id = ? AND tenant_id = ?', id, tenant) as
      | { id: string; meeting_id: string; payload: string }
      | undefined
    if (!protocol) return json(res, { error: 'протокол не найден' }, 404)
    let meetings: { title: string; when?: string | null; participants?: string[] }[] = []
    try {
      meetings = (JSON.parse(protocol.payload) as { meetings?: typeof meetings }).meetings ?? []
    } catch {
      meetings = []
    }
    const tasks = all(
      `SELECT id, title, status, assignee_name, due, executor FROM task
       WHERE tenant_id = ? AND source_protocol_id = ? ORDER BY COALESCE(due, '9999') ASC`,
      tenant, id,
    ) as { id: string; title: string; status: string; assignee_name: string | null; due: string | null; executor: string }[]
    const today = new Date().toISOString().slice(0, 10)
    return json(res, {
      protocolId: id,
      meetingId: protocol.meeting_id,
      tasks: tasks.map((t) => ({ ...t, overdue: Boolean(t.due && t.due < today && !['done', 'cancelled'].includes(t.status)) })),
      meetings: meetings.filter((m) => m.when),
    })
  }
  if (url.pathname === '/api/protocol/get') {
    const id = url.searchParams.get('id') ?? ''
    const row = one('SELECT id, meeting_id, summary, payload, status, created_at FROM protocol WHERE id = ? AND tenant_id = ?', id, tenant)
    if (!row) return json(res, { error: 'не найден' }, 404)
    return json(res, row)
  }
  if (url.pathname === '/api/protocol/save' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, summary, payload } = JSON.parse(body || '{}')
    const row = one('SELECT payload FROM protocol WHERE id = ? AND tenant_id = ?', id, tenant) as { payload: string } | undefined
    if (!row) return json(res, { error: 'не найден' }, 400)
    let next = row.payload
    if (payload) {
      try {
        JSON.parse(typeof payload === 'string' ? payload : JSON.stringify(payload))
        next = typeof payload === 'string' ? payload : JSON.stringify(payload)
      } catch {
        return json(res, { error: 'payload не JSON' }, 400)
      }
    }
    const nextSummary = summary ?? (JSON.parse(next) as { summary?: string }).summary ?? ''
    const beforeSummary = (JSON.parse(row.payload) as { summary?: string }).summary ?? ''
    if (beforeSummary && nextSummary && beforeSummary !== nextSummary) {
      const { addCorrection } = await import('./agent/learning.ts')
      addCorrection(db, {
        tenantId: tenant,
        kind: 'protocol',
        before: beforeSummary,
        after: nextSummary,
        note: 'правка протокола в админке',
      })
    }
    db.prepare('UPDATE protocol SET payload = ?, summary = ? WHERE id = ?').run(next, nextSummary, id)
    logEvent(db, 'protocol.edited', { type: 'protocol', id }, { tenant })
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/protocol/reopen' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}')
    const info = db.prepare("UPDATE protocol SET status = 'proposed' WHERE id = ? AND tenant_id = ?").run(id, tenant)
    return json(res, { ok: info.changes > 0 })
  }
  if (url.pathname === '/api/protocol/delete' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}')
    db.prepare('DELETE FROM protocol WHERE id = ? AND tenant_id = ?').run(id, tenant)
    db.prepare('DELETE FROM outbox WHERE tenant_id = ? AND kind = ? AND subject LIKE ?').run(tenant, 'protocol_mail', '%')
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/protocol/regenerate' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}')
    const row = one('SELECT meeting_id FROM protocol WHERE id = ? AND tenant_id = ?', id, tenant) as { meeting_id: string } | undefined
    if (!row) return json(res, { error: 'протокол не найден' }, 404)
    try {
      const { runProtocol } = await import('./agent/tasks/protocol.ts')
      const result = await runProtocol(db, row.meeting_id, { tenantId: tenant, maxSegments: 120 })
      const saved = one('SELECT id FROM protocol WHERE meeting_id = ? AND tenant_id = ?', row.meeting_id, tenant) as { id: string } | undefined
      return json(res, { ok: true, protocolId: saved?.id ?? null, decisions: result.protocol.decisions.length })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/protocol/approve' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}')
    try {
      const { applyProtocol } = await import('./tasks/from-protocol.ts')
      const yandex = await import('./connectors/yandex.ts')
      return json(res, await applyProtocol(db, id, tenant, {
        createEvent: async (input) => yandex.createEvent({ summary: input.subject, start: input.start, end: input.end, description: input.body, location: input.location }),
      }))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 400)
    }
  }
  if (url.pathname === '/api/notifications') {
    return json(res, { paused: isPaused(db), until: pausedUntil(db) })
  }
  if (url.pathname === '/api/notifications/pause' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { minutes } = JSON.parse(body || '{}')
    const until = pauseNotifications(db, Number(minutes) || 60)
    return json(res, { paused: true, until })
  }
  if (url.pathname === '/api/notifications/resume' && req.method === 'POST') {
    resumeNotifications(db)
    return json(res, { paused: false, until: null })
  }
  if (url.pathname === '/api/task/plan') {
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const { id } = JSON.parse(body || '{}') as { id?: string }
      if (!id) return json(res, { error: 'нужен id задачи' }, 400)
      try {
        const { buildTaskPlan } = await import('./agent/tasks/plan.ts')
        return json(res, await buildTaskPlan(db, tenant, id))
      } catch (e) {
        return json(res, { error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    const id = url.searchParams.get('id') ?? ''
    const { getTaskPlan } = await import('./agent/tasks/plan.ts')
    return json(res, getTaskPlan(db, tenant, id))
  }
  if (url.pathname === '/api/task/plan/edit' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const payload = JSON.parse(body || '{}') as { id?: string; summary?: string; steps?: string[] }
    if (!payload.id) return json(res, { error: 'нужен id задачи' }, 400)
    try {
      const { saveTaskPlanEdits } = await import('./agent/tasks/plan.ts')
      return json(res, saveTaskPlanEdits(db, tenant, payload.id, payload))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 400)
    }
  }
  if (url.pathname === '/api/task/delegate' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const payload = JSON.parse(body || '{}') as { id?: string; assigneeName?: string; executor?: 'human' | 'agent'; due?: string }
    if (!payload.id) return json(res, { error: 'нужен id задачи' }, 400)
    try {
      const { delegateTask } = await import('./agent/tasks/plan.ts')
      return json(res, delegateTask(db, tenant, payload.id, payload))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 400)
    }
  }
  if (url.pathname === '/api/signals/manual' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const payload = JSON.parse(body || '{}') as { text?: string; subject?: string }
    const text = payload.text?.trim()
    if (!text) return json(res, { error: 'нужен текст' }, 400)
    try {
      const { storeSignal } = await import('./ingest/signals.ts')
      const { ensureTriageTable } = await import('./agent/tasks/triage.ts')
      const externalId = `manual:${Date.now().toString(36)}`
      const signal = storeSignal(db, {
        channel: 'manual',
        externalId,
        tenantId: tenant,
        author: 'руководитель',
        subject: payload.subject?.trim() || text.slice(0, 80),
        body: text,
        receivedAt: new Date().toISOString(),
      })
      ensureTriageTable(db)
      const decisionId = `triage:${signal.id.slice(-16)}`
      db.prepare(
        `INSERT INTO triage_decision(id, signal_id, tenant_id, action, assignee, reason, sensitive, rule_id, source, status, created_at)
         VALUES (?, ?, ?, 'спросить_руководителя', NULL, 'ручной ввод — нужно решение', 0, NULL, 'manual', 'proposed', ?)
         ON CONFLICT(signal_id) DO UPDATE SET reason = excluded.reason, status = 'proposed'`,
      ).run(decisionId, signal.id, tenant, new Date().toISOString())
      return json(res, { ok: true, signalId: signal.id, decisionId })
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 500)
    }
  }
  if (url.pathname === '/api/agent/tasks') {
    return json(res, all(
      `SELECT id, title, status, priority, kind, executor, agent_state, assignee_name, due, created_at
       FROM task WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 100`,
      tenant,
    ))
  }
  if (url.pathname === '/api/agent/queue') return json(res, pickAgentTasks(db, tenant))
  if (url.pathname === '/api/agent/run' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}')
    try {
      return json(res, await runAgentTask(db, id))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 400)
    }
  }
  if (url.pathname === '/api/agent/retry' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}')
    try {
      const { runAgentTask } = await import('./agent/tasks/runner.ts')
      return json(res, await runAgentTask(db, id))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 400)
    }
  }
  if (url.pathname === '/api/agent/cancel' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}')
    const row = one('SELECT status, agent_state FROM task WHERE id = ? AND tenant_id = ?', id, tenant) as
      | { status: string; agent_state: string | null }
      | undefined
    if (!row) return json(res, { error: 'задача не найдена' }, 404)
    if (row.agent_state === 'running') return json(res, { error: 'задача уже выполняется, отмена недоступна' }, 400)
    db.prepare("UPDATE task SET status = 'cancelled', agent_state = 'cancelled' WHERE id = ?").run(id)
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/agent/create' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { title, description, kind, executor, priority, due, assigneeName } = JSON.parse(body || '{}')
    if (!title?.trim()) return json(res, { error: 'нужен заголовок' }, 400)
    const id = `task:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    try {
      const created = createTask(db, {
        id,
        tenantId: tenant,
        title: title.trim(),
        description: description ?? null,
        kind: kind ?? 'own',
        executor: executor ?? 'human',
        priority: priority ?? 'normal',
        due: due ?? null,
        assigneeName: assigneeName ?? null,
      })
      return json(res, created)
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 400)
    }
  }
  if (url.pathname === '/api/agent/move' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, status } = JSON.parse(body || '{}')
    const allowed = ['open', 'inbox', 'todo', 'in_progress', 'review', 'done', 'cancelled']
    if (!allowed.includes(status)) return json(res, { error: 'неизвестный статус' }, 400)
    const now = new Date().toISOString()
    const info = db.prepare(
      `UPDATE task SET status = ?, updated_at = ?,
         closed_at = CASE WHEN ? IN ('done','cancelled') THEN ? ELSE NULL END
       WHERE id = ? AND tenant_id = ?`,
    ).run(status, now, status, now, id, tenant)
    return json(res, { ok: info.changes > 0 })
  }
  if (url.pathname === '/api/agent/drafts') {
    return json(res, all(
      `SELECT r.task_id, r.state, r.draft, r.error, r.started_at, t.title, t.tenant_id
       FROM agent_run r JOIN task t ON t.id = r.task_id
       WHERE t.tenant_id = ? ORDER BY r.started_at DESC LIMIT 50`,
      tenant,
    ))
  }
  if (url.pathname === '/api/telemetry') {
    const scope = url.searchParams.get('scope') ?? 'tenant'
    return json(res, {
      events: recentEvents(db, Number(url.searchParams.get('limit') ?? 50), url.searchParams.get('type') ?? undefined, scope === 'all' ? undefined : tenant),
      counts: countByType(db),
    })
  }
  if (url.pathname === '/api/hooks') return json(res, loadHooks(db))
  if (url.pathname === '/api/hooks/add' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, name, when, then, enabled } = JSON.parse(body || '{}')
    if (!id || !name) return json(res, { error: 'нужны id и name' }, 400)
    addHook(db, { id, name, when: when ?? {}, then: then ?? {}, enabled })
    return json(res, loadHooks(db))
  }
  if (url.pathname === '/api/hooks/remove' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}')
    db.prepare('DELETE FROM hook WHERE id = ?').run(id)
    return json(res, loadHooks(db))
  }
  if (url.pathname === '/api/hooks/seed' && req.method === 'POST') {
    seedDefaultHooks(db)
    return json(res, loadHooks(db))
  }
  if (url.pathname === '/api/tenants/delete' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id } = JSON.parse(body || '{}')
    const counts = one(
      `SELECT
         (SELECT COUNT(1) FROM meeting WHERE tenant_id = ?) AS meetings,
         (SELECT COUNT(1) FROM task WHERE tenant_id = ?) AS tasks,
         (SELECT COUNT(1) FROM source_signal WHERE tenant_id = ?) AS signals,
         (SELECT COUNT(1) FROM protocol WHERE tenant_id = ?) AS protocols`,
      id, id, id, id,
    ) as { meetings: number; tasks: number; signals: number; protocols: number }
    if (counts.meetings + counts.tasks + counts.signals + counts.protocols > 0) {
      return json(res, { error: 'у тенанта есть данные, удаление запрещено', counts }, 400)
    }
    db.prepare('DELETE FROM tenant_integration WHERE tenant_id = ?').run(id)
    db.prepare('DELETE FROM tenant WHERE id = ?').run(id)
    for (const key of [`tenant_chat:${id}`, `tenant_profile:${id}`]) {
      db.prepare('DELETE FROM app_setting WHERE key = ?').run(key)
    }
    return json(res, { ok: true })
  }
  if (url.pathname === '/api/profile') {
    const tenantId = url.searchParams.get('tenant') ?? tenant
    const saved = one("SELECT value FROM app_setting WHERE key = ?", `tenant_profile:${tenantId}`) as { value: string } | undefined
    const path = saved?.value || join('profiles', `${tenantId}.yaml`)
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const { yaml, path: requestedPath } = JSON.parse(body || '{}') as { yaml?: string; path?: string }
      if (!yaml?.trim()) return json(res, { error: 'нужен YAML профиля' }, 400)
      const target = (requestedPath || path).replace(/\\/g, '/')
      if (target.includes('..') || target.startsWith('/') || !target.startsWith('profiles/')) {
        return json(res, { error: 'путь должен быть внутри profiles/' }, 400)
      }
      try {
        const { loadProfileFromYaml } = await import('./core/profile.ts')
        const profile = loadProfileFromYaml(yaml)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, yaml, 'utf8')
        db.prepare(
          "INSERT INTO app_setting(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        ).run(`tenant_profile:${tenantId}`, target)
        logEvent(db, 'tenant.profile_saved', { type: 'tenant', id: tenantId }, { path: target })
        return json(res, { ok: true, path: target, profile })
      } catch (e) {
        return json(res, { error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    const text = existsSync(path)
      ? readFileSync(path, 'utf8')
      : `name: Новый руководитель\nrole: Руководитель\ngoals:\n  - Освободить время под стратегию\nneverWithoutApproval:\n  - Деньги и договоры\nautoAllowed:\n  - Напоминания и сводки\nchannels:\n  approvals: telegram\n  reports: telegram\nstyle: Коротко и по делу\ntimezone: Europe/Moscow\n`
    let profile: unknown = null
    if (existsSync(path)) {
      try {
        const { loadProfileFromYaml } = await import('./core/profile.ts')
        profile = loadProfileFromYaml(text)
      } catch {}
    }
    return json(res, { path, yaml: text, exists: existsSync(path), profile })
  }
  if (url.pathname === '/api/tenants') return json(res, listTenants(db))
  if (url.pathname === '/api/tenants/create' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, name, chatId, profilePath } = JSON.parse(body || '{}')
    try {
      createTenant(db, { id, name, chatId, profilePath })
      return json(res, listTenants(db))
    } catch (e) {
      return json(res, { error: e instanceof Error ? e.message : String(e) }, 400)
    }
  }
  if (url.pathname === '/api/protocols') {
    return json(res, all(
      `SELECT p.id, p.meeting_id, p.tenant_id, p.summary, json_extract(p.payload, '$.title') AS title, p.status, p.created_at, p.protocol_no,
              (SELECT url FROM external_link WHERE entity_type = 'protocol' AND entity_id = p.id AND system = 'confluence') AS confluence_url
       FROM protocol p WHERE p.tenant_id = ? ORDER BY p.created_at DESC LIMIT 50`,
      tenant,
    ))
  }
  if (url.pathname === '/api/calendar/events') {
    const from = url.searchParams.get('from') ?? '2026-01-01'
    const to = url.searchParams.get('to') ?? '2027-12-31'
    const rows = all(
      'SELECT summary, start_at, end_at, categories, description, link, attendees FROM calendar_event WHERE tenant_id = ? AND start_at >= ? AND start_at <= ? ORDER BY start_at LIMIT 500',
      tenant, new Date(from).toISOString(), new Date(to).toISOString(),
    )
    return json(res, rows)
  }
  if (url.pathname === '/api/calendar') {
    const date = url.searchParams.get('date') ?? demoToday()
    return json(res, eventsForDay(db, tenant, date))
  }
  if (url.pathname === '/api/today') {
    return json(res, todaySnapshot(db, tenant, demoToday()))
  }

  // статика
  const file = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '')
  try {
    const html = readFileSync(join(here, '..', 'web', file))
    const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html'
    res.writeHead(200, { 'content-type': `${type}; charset=utf-8` })
    res.end(html)
  } catch {
    res.writeHead(404)
    res.end('not found')
  }
}

createServer((req, res) => {
  handle(req, res).catch((e) => json(res, { error: String(e?.message ?? e) }, 500))
}).listen(PORT, process.env.WORKPLACE_HOST ?? '127.0.0.1', () => {
  console.log(`workplace ui: http://127.0.0.1:${PORT}`)

  const minutes = Number(process.env.AUTO_SYNC_MINUTES ?? 5)
  if (Number.isFinite(minutes) && minutes > 0) {
    const tenantId = process.env.AUTO_SYNC_TENANT ?? 'work'
    const run = async () => {
      const base = `http://127.0.0.1:${PORT}`
      for (const [name, path] of [
        ['yandex-mail', `/api/yandex/mail/sync?tenant=${tenantId}`],
        ['yandex-calendar', `/api/yandex/calendar/sync?tenant=${tenantId}`],
        ['jira-tasks', `/api/atlassian/push/tasks?tenant=${tenantId}`],
      ] as [string, string][]) {
        try {
          const res = await fetch(base + path, { method: 'POST' })
          const data = await res.json() as { error?: string }
          console.log(`[auto-sync][${name}] ${res.status}${data.error ? ` ${data.error}` : ''}`)
        } catch (e) {
          console.error(`[auto-sync][${name}] ${e instanceof Error ? e.message : String(e)}`)
        }
      }
    }
    setTimeout(run, 15_000)
    setInterval(run, minutes * 60_000)
    console.log(`auto-sync: каждые ${minutes} мин, тенант ${tenantId}`)
  }
})

