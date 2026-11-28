// FILE: workplace/scripts/seed-demo-closed.ts
// PURPOSE: Демо-данные для вечернего и недельного отчёта: 3 закрытые задачи с closed_at = DEMO_TODAY.
// SCOPE: идемпотентная вставка задач demo-t013..demo-t015 в тенант work; существующие строки не трогает.
// DEPENDS: src/db.ts (openDb)
// LINKS: scripts/scheduler.ts (eveningSummary, weeklySummary), docs/scenario-coverage.md
//
// Запуск внутри контейнера app:  node scripts/seed-demo-closed.ts work
import { openDb } from '../src/db.ts'

const tenantId = process.argv[2] ?? 'work'
const demoToday = process.env.DEMO_TODAY ?? '2026-12-07'
const closedAt = `${demoToday}T18:00:00.000Z`
const db = openDb(process.env.WORKPLACE_DB ?? 'workplace.db')

// Сроки раньше closed_at: закрытые задачи не должны попадать в «просрочено».
const rows = [
  {
    id: 'demo-t013',
    title: 'Согласовать скрипт звонка для SMB',
    project: 'work-smb',
    due: '2026-12-04',
    assignee: 'Ольга Смирнова',
  },
  {
    id: 'demo-t014',
    title: 'Закрыть спор по счёту «ТехноСтрой»',
    project: 'work-smb',
    due: '2026-12-05',
    assignee: 'Мария Лебедева',
  },
  {
    id: 'demo-t015',
    title: 'Утвердить план найма на декабрь',
    project: 'work-smb',
    due: '2026-12-07',
    assignee: 'Алексей Новиков',
  },
]

const insert = db.prepare(
  `INSERT INTO task (id, tenant_id, project_id, title, description, status, priority, due,
                     created_at, updated_at, closed_at, kind, executor, assignee_name)
   VALUES (?, ?, ?, ?, ?, 'done', 'normal', ?, ?, ?, ?, 'own', 'human', ?)
   ON CONFLICT(id) DO NOTHING`,
)

let created = 0
for (const row of rows) {
  const result = insert.run(
    row.id,
    tenantId,
    row.project,
    row.title,
    `Источник: демо-данные · закрыто ${demoToday}`,
    row.due,
    '2026-12-01T09:00:00.000Z',
    closedAt,
    closedAt,
    row.assignee,
  )
  created += result.changes
}

const done = (db.prepare("SELECT COUNT(1) AS n FROM task WHERE tenant_id = ? AND status = 'done'").get(tenantId) as { n: number }).n
console.log(JSON.stringify({ tenantId, demoToday, added: created, doneTotal: done }))
