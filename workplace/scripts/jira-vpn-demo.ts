// Проверка коннектора Jira закрытого контура: чтение и сухой прогон публикации.
import { openDb } from '../src/db.ts'
import { addConnector, pushTaskVia, connectorStatus } from '../src/connectors.ts'
import { AtlassianClient } from '../src/connectors/atlassian.ts'

const db = openDb('workplace.db')
addConnector(db, {
  id: 'jira-vpn',
  type: 'jira-vpn',
  title: 'Jira Alfa (VPN)',
  config: { projectKey: 'TEST', allowWrite: false },
})

const status = connectorStatus(db).find((c) => c.id === 'jira-vpn')
console.log('коннектор:', status)

const task = db.prepare("SELECT id FROM task WHERE tenant_id = 'alfa' LIMIT 1").get() as { id: string } | undefined
if (task) {
  const res = await pushTaskVia(db, task.id, 'jira-vpn')
  console.log('публикация (dry-run):', res)
}

const client = new AtlassianClient()
console.log('jira:', JSON.stringify(await client.jiraMyself()))
console.log('confluence:', JSON.stringify(await client.confluenceSearch('type=page and title~"задач"')))
db.close()
