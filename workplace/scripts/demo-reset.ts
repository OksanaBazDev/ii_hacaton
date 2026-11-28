// FILE: workplace/scripts/demo-reset.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Возврат демо-состояния сценария «Утренний план и решения» к предсказуемому старту.
//   SCOPE: 3 закрытые задачи demo-t013..015; решения из digest:state:* и из задач с маркером triage:*
//          снова proposed; удаление этих задач; очистка digest:state/choices и last_digest_message_id.
//   DEPENDS: src/db.ts
//   LINKS: scripts/seed-demo-closed.ts, scripts/scenario1-smoke.ts, web/index.html (кнопка «Собрать и отправить»)
// END_MODULE_CONTRACT
//
// Идемпотентно: повторный запуск ничего не ломает.
// Запуск внутри контейнера app:  node scripts/demo-reset.ts work
import { openDb } from '../src/db.ts'

const tenantId = process.argv[2] ?? 'work'
const demoToday = process.env.DEMO_TODAY ?? '2026-12-07'
const db = openDb(process.env.WORKPLACE_DB ?? 'workplace.db')

// 1. Закрытые задачи для вечернего и недельного отчёта (те же, что в seed-demo-closed.ts).
const closedAt = `${demoToday}T18:00:00.000Z`
const closedRows = [
  { id: 'demo-t013', title: 'Согласовать скрипт звонка для SMB', due: '2026-12-04', assignee: 'Ольга Смирнова' },
  { id: 'demo-t014', title: 'Закрыть спор по счёту «ТехноСтрой»', due: '2026-12-05', assignee: 'Мария Лебедева' },
  { id: 'demo-t015', title: 'Утвердить план найма на декабрь', due: '2026-12-07', assignee: 'Алексей Новиков' },
]
const insertClosed = db.prepare(
  `INSERT INTO task (id, tenant_id, project_id, title, description, status, priority, due,
                     created_at, updated_at, closed_at, kind, executor, assignee_name)
   VALUES (?, ?, 'work-smb', ?, ?, 'done', 'normal', ?, ?, ?, ?, 'own', 'human', ?)
   ON CONFLICT(id) DO NOTHING`,
)

/** Маркер в описании задачи: и старый «triage:<hex>», и текущий «triage:triage:<hex>». */
function decisionIdFromDescription(description: string | null): string | null {
  if (!description) return null
  const match = /(?:triage:)+([0-9a-f]{6,})/i.exec(description)
  return match ? `triage:${match[1]}` : null
}

// 2. Решения, с которыми работали тестовые дайджесты: из digest:state:<messageId> и из задач с маркером.
const stateRows = db.prepare("SELECT key, value FROM app_setting WHERE key LIKE 'digest:state:%'").all() as
  { key: string; value: string }[]
const decisionIds = new Set<string>()
for (const row of stateRows) {
  try {
    const state = JSON.parse(row.value) as { tenantId?: string; items?: { id?: string }[] }
    if (state.tenantId && state.tenantId !== tenantId) continue
    for (const item of state.items ?? []) if (item?.id) decisionIds.add(item.id)
  } catch {
    // битый state игнорируем — его всё равно удаляем ниже
  }
}
const triageTasks = db.prepare(
  "SELECT id, description FROM task WHERE tenant_id = ? AND description LIKE '%triage:%'",
).all(tenantId) as { id: string; description: string | null }[]
for (const task of triageTasks) {
  const id = decisionIdFromDescription(task.description)
  if (id) decisionIds.add(id)
}

const decisionStatus = db.prepare('SELECT status FROM triage_decision WHERE id = ?')
const revert = db.prepare("UPDATE triage_decision SET status = 'proposed' WHERE id = ? AND status IN ('approved','rejected')")
const dropTasks = db.prepare("DELETE FROM task WHERE tenant_id = ? AND description LIKE ?")

let reverted = 0
let tasksDropped = 0
db.transaction(() => {
  for (const id of decisionIds) {
    if (decisionStatus.get(id)) reverted += revert.run(id).changes
    tasksDropped += dropTasks.run(tenantId, `%triage:${id}%`).changes
  }
  for (const row of closedRows) {
    insertClosed.run(
      row.id, tenantId, row.title,
      `Источник: демо-данные · закрыто ${demoToday}`,
      row.due, '2026-12-01T09:00:00.000Z', closedAt, closedAt, row.assignee,
    )
  }
  db.prepare(
    "DELETE FROM app_setting WHERE key LIKE 'digest:state:%' OR key LIKE 'digest:choices:%' OR key = 'last_digest_message_id'",
  ).run()
})()

const countTasks = (where: string) =>
  (db.prepare(`SELECT COUNT(1) AS n FROM task WHERE tenant_id = ? AND ${where}`).get(tenantId) as { n: number }).n
const done = countTasks("status = 'done'")
const open = countTasks("status NOT IN ('done','cancelled')")
const proposed = (db.prepare(
  "SELECT COUNT(1) AS n FROM triage_decision WHERE tenant_id = ? AND status = 'proposed'",
).get(tenantId) as { n: number }).n
const triageLeft = countTasks("description LIKE '%triage:%'")

console.log(JSON.stringify({
  tenantId,
  demoToday,
  digestStatesCleared: stateRows.length,
  decisionsReverted: reverted,
  tasksDropped,
  tasksTotal: done + open,
  tasksDone: done,
  tasksOpen: open,
  decisionsProposed: proposed,
  triageTasksLeft: triageLeft,
}, null, 2))
