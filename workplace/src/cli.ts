// FILE: workplace/src/cli.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: CLI прототипа: init, import, extract, list, accept, reject, search, stats.
//   SCOPE: разбор аргументов, начальные данные дерева, печать результатов.
//   DEPENDS: src/db.ts, src/importer.ts, src/extractor.ts, src/search.ts
//   LINKS: workplace-model.md
// END_MODULE_CONTRACT

import { openDb } from './db.ts'
import { importMeeting } from './importer.ts'
import { acceptExtract, extractMeeting, rejectExtract } from './extractor.ts'
import { extractMeetingLlm } from './llm-extractor.ts'
import { searchSegments } from './search.ts'
import { reindexVectors } from './indexer.ts'
import { applyAttribution } from './attribution.ts'
import { duplicateCandidates, mergePersons, addIdentity, identityKinds, normalizeValue, addIdentityKind, setKindEnabled } from './identity.ts'
import { connectorStatus, addConnector, setConnectorEnabled, pushTaskVia, pullTaskVia } from './connectors.ts'

const MEETINGS_ROOT = process.env.MEETINGS_ROOT
  ?? 'C:\\Users\\IKotelnikov\\Desktop\\Projects\\meeting-recorder\\data\\meetings'

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}

// Позиционные аргументы без флагов и их значений.
function positional(args: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) { i++; continue }
    out.push(args[i])
  }
  return out
}

function requireTenant(): string {
  const t = arg('tenant') ?? process.env.WORKPLACE_TENANT
  if (!t) throw new Error('укажи --tenant (develonica | alfa | business | personal) или задай WORKPLACE_TENANT')
  return t
}

function seed(db: ReturnType<typeof openDb>): void {
  const tenant = db.prepare(
    'INSERT INTO tenant(id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name',
  )
  const org = db.prepare('INSERT OR IGNORE INTO organization(id, name) VALUES (?, ?)')
  const role = db.prepare('INSERT OR IGNORE INTO org_role(org_id, tenant_id, relation) VALUES (?, ?, ?)')
  const project = db.prepare(
    `INSERT OR IGNORE INTO project(id, tenant_id, parent_id, kind, org_parent, client_org_id, our_role, name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )

  db.transaction(() => {
    tenant.run('develonica', 'Девелоника')
    tenant.run('alfa', 'Альфа-Банк')
    tenant.run('business', 'Личные бизнесы')
    tenant.run('personal', 'Личное')

    org.run('develonica', 'Девелоника')
    org.run('alfa', 'Альфа-Банк')
    org.run('kazna', 'Казна')
    org.run('mindstream', 'Майндстрим')
    role.run('kazna', 'develonica', 'client')
    role.run('mindstream', 'alfa', 'client')

    project.run('dev-sdls', 'develonica', null, 'product', null, null, 'developer', 'Локальный ИИ СДЛС')
    project.run('dev-sdls-kazna', 'develonica', 'dev-sdls', 'engagement', null, 'kazna', 'developer', 'Казна')
    project.run('dev-sdls-dit-oms', 'develonica', 'dev-sdls', 'engagement', null, null, 'developer', 'ДИТ ОМС')
    project.run('dev-naimix', 'develonica', null, 'project', null, null, 'developer', 'Naimix')

    project.run('alfa-orchestrator', 'alfa', null, 'product', null, null, 'developer', 'Оркестратор')
    project.run('alfa-mindstream', 'alfa', 'alfa-orchestrator', 'engagement', 'mindstream', 'mindstream', 'integrator', 'Майндстрим')

    project.run('biz-unblock', 'business', null, 'product', null, null, 'owner', 'Бот по разблокировкам')
    project.run('biz-varoom', 'business', null, 'business', null, null, 'owner', 'VAROOM')
    project.run('biz-kursov', 'business', null, 'project', null, null, 'owner', 'Проекты с В. Курсовым')

    project.run('pers-chinese', 'personal', null, 'learning', null, null, 'owner', 'Китайский язык (Университет Конфуция)')
    project.run('pers-school21', 'personal', null, 'learning', null, null, 'owner', 'Школа 21')
  })()
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2)
  const db = openDb(arg('db') ?? process.env.WORKPLACE_DB ?? 'workplace.db')

  switch (cmd) {
    case 'init': {
      seed(db)
      console.log('инициализировано:', db.prepare('SELECT COUNT(*) AS n FROM project').get())
      break
    }
    case 'import': {
      const folder = positional(rest)[0]
      if (!folder) throw new Error('укажи папку встречи')
      const t0 = Date.now()
      const res = await importMeeting(db, folder, { tenantId: requireTenant(), projectId: arg('project') })
      console.log(JSON.stringify({ ...res, ms: Date.now() - t0 }, null, 2))
      break
    }
    case 'extract': {
      const target = positional(rest)[0]
      if (!target) throw new Error('укажи meetingId или all')
      const ids = target === 'all'
        ? (db.prepare('SELECT id FROM meeting').all() as { id: string }[]).map((r) => r.id)
        : [target]
      const useRules = process.argv.includes('--rules')
      const tenantId = requireTenant()
      for (const id of ids) {
        const t0 = Date.now()
        const res = useRules
          ? extractMeeting(db, id, 'rules-v0', tenantId)
          : await extractMeetingLlm(db, id, { tenantId })
        console.log(id, JSON.stringify({ ...res, ms: Date.now() - t0 }))
      }
      break
    }
    case 'list': {
      const status = arg('status', 'proposed')
      const tenantId = requireTenant()
      const rows = db.prepare(
        `SELECT e.id, e.kind, e.confidence, e.status, json_extract(e.payload, '$.text') AS text
         FROM extract e JOIN meeting m ON m.id = e.meeting_id
         WHERE e.status = ? AND m.tenant_id = ?
         ORDER BY e.created_at DESC LIMIT 50`,
      ).all(status, tenantId)
      for (const r of rows as any[]) {
        console.log(`${r.id}  ${r.kind.padEnd(10)} ${r.confidence.toFixed(2)}  ${String(r.text).slice(0, 110)}`)
      }
      break
    }
    case 'accept':
    case 'reject': {
      const tenantId = requireTenant()
      for (const id of positional(rest)) {
        if (cmd === 'accept') console.log(id, acceptExtract(db, id, tenantId))
        else { rejectExtract(db, id, tenantId); console.log(id, 'rejected') }
      }
      break
    }
    case 'search': {
      const q = positional(rest).join(' ')
      if (!q) throw new Error('укажи запрос')
      const embedder = db.prepare("SELECT value FROM meta WHERE key = 'embedder'").get() as { value: string } | undefined
      if (embedder?.value?.startsWith('stub')) {
        console.error('! векторный индекс на заглушке: поиск идёт по FTS' + (process.argv.includes('--expand') ? ' + расширение запроса' : ''))
      }
      const hits = await searchSegments(db, q, {
        limit: Number(arg('limit', '10')),
        projectId: arg('project'),
        tenantId: requireTenant(),
        expand: process.argv.includes('--expand'),
      })
      for (const h of hits) {
        console.log(`[${h.score.toFixed(3)}] ${h.via.join('+')} ${h.projectId ?? '-'} ${h.speaker}: ${h.text.slice(0, 120)}`)
      }
      if (hits.length === 0) console.log('ничего не найдено')
      break
    }
    case 'reindex': {
      const res = await reindexVectors(db)
      console.log(JSON.stringify(res))
      break
    }
    case 'attribute': {
      const id = positional(rest)[0]
      if (!id) throw new Error('укажи meetingId')
      const tenantId = requireTenant()
      db.prepare(
        `INSERT INTO meeting_tenant_override(meeting_id, tenant_id, project_id, note, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(meeting_id) DO UPDATE SET tenant_id = excluded.tenant_id,
           project_id = excluded.project_id, note = excluded.note, created_at = excluded.created_at`,
      ).run(id, tenantId, arg('project') ?? null, arg('note') ?? null, new Date().toISOString())
      console.log(applyAttribution(db, id))
      break
    }
    case 'merge': {
      const [source, target] = positional(rest)
      if (!source || !target) throw new Error('укажи source и target person id')
      mergePersons(db, source, target)
      console.log('слито:', source, '→', target)
      break
    }
    case 'dupes': {
      const rows = duplicateCandidates(db)
      for (const d of rows) console.log(`${d.a}  ${d.b}  ${d.reason}`)
      if (rows.length === 0) console.log('кандидатов нет')
      break
    }
    case 'kinds': {
      for (const k of identityKinds(db, false)) {
        console.log(`${k.kind.padEnd(12)} ${k.scope.padEnd(7)} prio=${String(k.priority).padEnd(3)} ${k.title}`)
      }
      break
    }
    case 'ident': {
      const [personId, kind, ...restValue] = positional(rest)
      const value = restValue.join(' ')
      if (!personId || !kind || !value) throw new Error('формат: ident <personId> <kind> <value> [--scope alfa]')
      const scope = arg('scope') ?? ''
      addIdentity(db, personId, kind, value, scope, 'cli')
      console.log('добавлено:', kind, normalizeValue(kind, value, db), scope || 'global')
      break
    }
    case 'kind-add': {
      const [kind, ...titleParts] = positional(rest)
      const title = titleParts.join(' ')
      if (!kind || !title) throw new Error('формат: kind-add <kind> <название> [--scope global|tenant] [--priority 50] [--normalizer handle|email|phone|text]')
      const created = addIdentityKind(db, {
        kind,
        title,
        scope: (arg('scope') as 'global' | 'tenant' | undefined) ?? 'tenant',
        priority: Number(arg('priority') ?? 50),
        normalizer: arg('normalizer') ?? 'handle',
      })
      console.log('вид добавлен:', created)
      break
    }
    case 'kind-disable': {
      const kind = positional(rest)[0]
      if (!kind) throw new Error('укажи kind')
      setKindEnabled(db, kind, false)
      console.log('отключён:', kind)
      break
    }
    case 'tasks': {
      const t = requireTenant()
      const status = arg('status')
      const rows = db.prepare(
        `SELECT t.id, t.title, t.status, t.priority, t.due, p.name AS project
         FROM task t LEFT JOIN project p ON p.id = t.project_id
         WHERE t.tenant_id = ? AND (? IS NULL OR t.status = ?)
         ORDER BY t.created_at DESC LIMIT 200`,
      ).all(t, status, status) as any[]
      for (const r of rows) {
        console.log(`${r.status.padEnd(11)} ${(r.priority ?? 'normal').padEnd(6)} ${(r.due ?? '').slice(0,10).padEnd(11)} ${r.id}  ${String(r.title).slice(0, 90)}`)
      }
      if (rows.length === 0) console.log('задач нет')
      break
    }
    case 'task-add': {
      const title = positional(rest).join(' ')
      if (!title) throw new Error('формат: task-add <заголовок> [--project id] [--priority high] [--due 2026-12-01]')
      const t = requireTenant()
      const now = new Date().toISOString()
      const id = `task:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
      db.prepare(
        `INSERT INTO task(id, tenant_id, project_id, title, status, priority, due, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
      ).run(id, t, arg('project') ?? null, title, arg('priority') ?? 'normal', arg('due') ?? null, now, now)
      console.log('создана:', id)
      break
    }
    case 'task-status': {
      const [id, status] = positional(rest)
      if (!id || !status) throw new Error('формат: task-status <id> <open|in_progress|blocked|done|cancelled>')
      const now = new Date().toISOString()
      const info = db.prepare(
        `UPDATE task SET status = ?, updated_at = ?,
           closed_at = CASE WHEN ? IN ('done','cancelled') THEN ? ELSE NULL END
         WHERE id = ? AND tenant_id = ?`,
      ).run(status, now, status, now, id, requireTenant())
      console.log(info.changes > 0 ? 'обновлена' : 'не найдена')
      break
    }
    case 'task-push': {
      const id = positional(rest)[0]
      if (!id) throw new Error('формат: task-push <id> [--to <connectorId>]')
      console.log(await pushTaskVia(db, id, arg('to') ?? 'file'))
      break
    }
    case 'task-pull': {
      const id = positional(rest)[0]
      if (!id) throw new Error('формат: task-pull <id> [--to <connectorId>]')
      console.log('статус:', await pullTaskVia(db, id, arg('to') ?? 'jira'))
      break
    }
    case 'connectors': {
      for (const c of connectorStatus(db)) {
        console.log(`${c.id.padEnd(10)} ${c.type.padEnd(8)} ${c.enabled ? 'вкл' : 'выкл'}  ${c.ready ? 'готов' : 'не настроен: ' + c.problem}`)
      }
      break
    }
    case 'connector-add': {
      const [id, type] = positional(rest)
      if (!id || !type) throw new Error('формат: connector-add <id> <type> [--title ...] [--config \'{"url":"..."}\']')
      let config: Record<string, unknown> = {}
      if (arg('config')) config = JSON.parse(arg('config') as string) as Record<string, unknown>
      console.log(addConnector(db, { id, type, title: arg('title'), config }))
      break
    }
    case 'connector-toggle': {
      const [id, state] = positional(rest)
      if (!id) throw new Error('формат: connector-toggle <id> on|off')
      setConnectorEnabled(db, id, state !== 'off')
      console.log('ok')
      break
    }
    case 'stats': {
      const t = requireTenant()
      const q = (sql: string) => db.prepare(sql).get(t)
      console.log(JSON.stringify({
        tenant: t,
        meetings: q('SELECT COUNT(*) AS n FROM meeting WHERE tenant_id = ?'),
        segments: q('SELECT COUNT(*) AS n FROM segment s JOIN meeting m ON m.id = s.meeting_id WHERE m.tenant_id = ?'),
        vectors: q('SELECT COUNT(*) AS n FROM segment_vec v JOIN segment s ON s.rowid = v.rowid JOIN meeting m ON m.id = s.meeting_id WHERE m.tenant_id = ?'),
        extracts: q("SELECT COUNT(*) AS n FROM extract e JOIN meeting m ON m.id = e.meeting_id WHERE e.status = 'proposed' AND m.tenant_id = ?"),
        tasks: q('SELECT COUNT(*) AS n FROM task t JOIN project p ON p.id = t.project_id WHERE p.tenant_id = ?'),
        decisions: q('SELECT COUNT(*) AS n FROM decision d JOIN project p ON p.id = d.project_id WHERE p.tenant_id = ?'),
        obligations: q('SELECT COUNT(*) AS n FROM obligation o JOIN project p ON p.id = o.project_id WHERE p.tenant_id = ?'),
      }, null, 2))
      break
    }
    default:
      console.log('команды: init | import <folder> [--tenant t] | extract <id|all> --tenant t [--rules] | list --tenant t | accept <id> --tenant t | reject <id> --tenant t | search <q> --tenant t | reindex | stats --tenant t')
  }
  db.close()
}

main().catch((e) => {
  console.error('ошибка:', e instanceof Error ? e.message : e)
  process.exit(1)
})
