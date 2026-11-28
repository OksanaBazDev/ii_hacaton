// Переходы тестовой задачи DVLENGEXL-347 и проверка связи в базе.
import { DevelonicaRest } from '../src/connectors/develonica-rest.ts'
import { openDb } from '../src/db.ts'

const key = process.argv[2] ?? 'DVLENGEXL-347'
const rest = new DevelonicaRest({ host: 'jira' })

const list = (await rest.request(`/rest/api/2/issue/${key}/transitions`)) as {
  transitions: { id: string; name: string }[]
}
console.log('переходы:', list.transitions.map((t) => `${t.id}:${t.name}`).join(', '))

const toWork = list.transitions.find((t) => /работ|progress/i.test(t.name))
if (toWork) {
  await rest.request(`/rest/api/2/issue/${key}/transitions`, { method: 'POST', body: { transition: { id: toWork.id } } })
  console.log('переведена в:', toWork.name)
}

const close = list.transitions.find((t) => /закрыт|closed|done|готов/i.test(t.name))
if (close && close.id !== toWork?.id) {
  await rest.request(`/rest/api/2/issue/${key}/transitions`, { method: 'POST', body: { transition: { id: close.id } } })
  console.log('закрыта через:', close.name)
}

const issue = (await rest.request(`/rest/api/2/issue/${key}?fields=status,summary`)) as {
  fields: { status: { name: string } }
}
console.log('итоговый статус:', issue.fields.status.name)

const db = openDb('workplace.db')
const links = db.prepare('SELECT * FROM external_link WHERE external_id = ?').all(key) as { task_id: string; connector_id: string; url: string }[]
console.log('связь в базе:', links)
db.close()
