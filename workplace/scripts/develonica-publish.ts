// Публикация задачи из трекера в Jira Девелоники (DVLENGEXL), реальная запись.
import { openDb } from '../src/db.ts'
import { setIntegration } from '../src/core/integrations.ts'
import { addConnector, pushTaskVia } from '../src/connectors.ts'
import { createTask } from '../src/core/task-model.ts'
import { DevelonicaRest } from '../src/connectors/develonica-rest.ts'

const db = openDb('workplace.db')
const tenant = 'develonica'
const projectKey = 'DVLENGEXL'

setIntegration(db, {
  tenantId: tenant,
  kind: 'jira',
  system: 'develonica',
  baseUrl: 'https://jira.develonica.group',
  target: projectKey,
})

const rest = new DevelonicaRest({ host: 'jira' })
const perms = (await rest.request(`/rest/api/2/mypermissions?projectKey=${projectKey}`)) as {
  permissions?: { CREATE_ISSUES?: { havePermission?: boolean } }
}
console.log('право создавать в', projectKey, '=', perms.permissions?.CREATE_ISSUES?.havePermission === true)

addConnector(db, {
  id: 'jira-develonica',
  type: 'jira-develonica',
  title: 'Jira Девелоники',
  config: { projectKey, issueType: 'Task', allowWrite: true },
})

const id = `task:pub:${Date.now().toString(36)}`
createTask(db, {
  id,
  tenantId: tenant,
  title: '[workplace] тест публикации из задачи — можно удалить',
  description: 'Создано из задачи трекера рабочего места. Проверка записи в Jira Девелоники.',
  kind: 'own',
  executor: 'human',
})

const res = await pushTaskVia(db, id, 'jira-develonica')
console.log('публикация:', JSON.stringify(res))

if (res.externalId && !res.externalId.startsWith('preview:')) {
  const issue = (await rest.request(`/rest/api/2/issue/${res.externalId}?fields=summary,status`)) as {
    key: string
    fields: { summary: string; status: { name: string } }
  }
  console.log('в Jira:', issue.key, '|', issue.fields.summary, '|', issue.fields.status.name)

  const comment = (await rest.request(`/rest/api/2/issue/${res.externalId}/comment`, {
    method: 'POST',
    body: { body: 'Комментарий из рабочего места: публикация работает.' },
  })) as { id: string }
  console.log('комментарий:', comment.id)
}

db.close()
