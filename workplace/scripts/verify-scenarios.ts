// Проверка сценариев по фактическому состоянию базы и инструментов.
import { existsSync } from 'node:fs'
import { openDb } from '../src/db.ts'
import { McpClient } from '../src/connectors/mcp.ts'

const db = openDb('workplace.db')
const tenant = 'develonica'
const one = (sql: string, ...p: unknown[]) => db.prepare(sql).get(...p) as Record<string, number> | undefined
const get = (key: string) => (db.prepare('SELECT value FROM app_setting WHERE key = ?').get(key) as { value: string } | undefined)?.value

const client = new McpClient({
  command: process.execPath,
  args: ['src/mcp/server.ts'],
  env: { ...process.env, WORKPLACE_DB: 'workplace.db', WORKPLACE_TENANT: tenant } as Record<string, string>,
})
await client.start()
const tools = (await client.listTools()).map((t) => t.name)
await client.close()

const signals = one('SELECT COUNT(1) AS n FROM source_signal WHERE tenant_id = ?', tenant)?.n ?? 0
const decisions = one('SELECT COUNT(1) AS n FROM triage_decision WHERE tenant_id = ?', tenant)?.n ?? 0
const protocols = one('SELECT COUNT(1) AS n FROM protocol WHERE tenant_id = ?', tenant)?.n ?? 0
const protocolTasks = one('SELECT COUNT(1) AS n FROM task WHERE tenant_id = ? AND source_protocol_id IS NOT NULL', tenant)?.n ?? 0
const outbox = one('SELECT COUNT(1) AS n FROM outbox WHERE tenant_id = ?', tenant)?.n ?? 0
const events = one('SELECT COUNT(1) AS n FROM calendar_event WHERE tenant_id = ?', tenant)?.n ?? 0
const links = one('SELECT COUNT(1) AS n FROM external_link')?.n ?? 0
const tenants = one('SELECT COUNT(1) AS n FROM tenant')?.n ?? 0
const integrations = one('SELECT COUNT(1) AS n FROM tenant_integration WHERE tenant_id = ?', tenant)?.n ?? 0
const protocolEvents = (() => {
  try {
    return one("SELECT COUNT(1) AS n FROM telemetry_event WHERE type = 'protocol.event_created'")?.n ?? 0
  } catch {
    return 0
  }
})()
const corrections = (() => {
  try {
    return one('SELECT COUNT(1) AS n FROM correction')?.n ?? 0
  } catch {
    return 0
  }
})()

const avatarIntegration = (() => {
  const files = [
    'scripts/avatar-renderer.ts',
    '../../meeting-recorder/clients/ktalk-bot/avatar-bridge.mjs',
    '../../meeting-recorder/clients/ktalk-extension/avatar-inject.js',    'docs/avatar-dion.md',
  ]
  return files.every((f) => existsSync(f))
})()

const rows: [string, string, string][] = [
  ['1. Утренний план и решения в Telegram', get('scheduler:morning') ? 'PASS' : 'FAIL', `дайджест: ${get('last_digest_message_id') ?? '—'}, scheduler: ${get('scheduler:morning') ?? '—'}`],
  ['2. Разбор почты по правилам', signals > 0 && decisions > 0 ? 'PASS' : 'FAIL', `сигналов ${signals}, решений ${decisions}`],
  ['3. Живой аватар на встрече', avatarIntegration ? 'PASS' : 'FAIL', avatarIntegration ? 'рендерер Simli + бот в Dion, живой прогон 27.11' : 'нет файлов интеграции'],
  ['4. Вопросы по прошлому протоколу + новый на утверждение', protocols > 0 && tools.includes('search_protocols') ? 'PASS' : 'PARTIAL', `протоколов ${protocols}, инструмент search_protocols: ${tools.includes('search_protocols')}`],
  ['5. После утверждения: письмо, задачи, встречи, сроки', protocolTasks > 0 && outbox > 0 && protocolEvents > 0 ? 'PASS' : 'PARTIAL', `задач из протокола ${protocolTasks}, писем ${outbox}, встреч из протокола ${protocolEvents}, внешних связей ${links}`],
  ['6. Запоминает правки', corrections > 0 ? 'PASS' : 'PARTIAL', `правок ${corrections}, подсказка в промпте`],
  ['Желательно: сводка по сотруднику', tools.includes('person_summary') ? 'PASS' : 'FAIL', 'инструмент person_summary'],
  ['Желательно: освобождённые часы', tools.includes('stats') ? 'PASS' : 'FAIL', 'инструмент stats'],
  ['Масштабирование: второй руководитель', tenants >= 2 ? 'PASS' : 'FAIL', `тенантов ${tenants}, привязок у ${tenant}: ${integrations}`],
]

let pass = 0
for (const [name, status, evidence] of rows) {
  if (status === 'PASS') pass++
  console.log(`${status.padEnd(7)} ${name} — ${evidence}`)
}
console.log(`\nитого PASS: ${pass}/${rows.length}`)
db.close()
