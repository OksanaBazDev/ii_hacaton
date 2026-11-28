// Прогон переходов на тестовой задаче Девелоники.
import { DevelonicaBrowser } from '../src/connectors/develonica.ts'

const b = new DevelonicaBrowser()
const key = process.argv[2] ?? 'KASDEV-4864'

for (const [id, name] of [['41', 'В работу'], ['31', 'Открыт']] as const) {
  try {
    await b.request('jira', `/rest/api/2/issue/${key}/transitions`, { method: 'POST', body: { transition: { id } } })
    console.log(`переход ${name}: ок`)
  } catch (e) {
    console.log(`переход ${name}: ошибка — ${e instanceof Error ? e.message : e}`)
  }
}

const issue = (await b.request('jira', `/rest/api/2/issue/${key}`)) as { fields: { status: { name: string } } }
console.log('текущий статус:', issue.fields.status.name)
await b.close()
