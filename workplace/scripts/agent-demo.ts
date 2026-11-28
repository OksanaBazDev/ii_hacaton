// Демонстрация агентской задачи на живой модели.
import { openDb } from '../src/db.ts'
import { createTask } from '../src/core/task-model.ts'
import { pickAgentTasks, runAgentTask, latestRun } from '../src/agent/tasks/runner.ts'
import { createHash } from 'node:crypto'

const db = openDb('workplace.db')
const tenant = process.argv[2] ?? 'develonica'

const id = `task:demo:${createHash('sha1').update(String(Date.now())).digest('hex').slice(0, 10)}`
createTask(db, {
  id,
  tenantId: tenant,
  title: 'Напомнить Ольге про КП до пятницы',
  description: 'Клиент ждёт КП, срок — пятница. Подготовь короткое напоминание.',
  executor: 'agent',
  status: 'todo',
  priority: 'normal',
})

console.log('очередь:', pickAgentTasks(db, tenant).map((t) => t.title))
const res = await runAgentTask(db, id)
console.log('состояние:', res.state)
console.log('черновик:', JSON.stringify(res.draft).slice(0, 300))
console.log('последний запуск:', latestRun(db, id))
db.close()
