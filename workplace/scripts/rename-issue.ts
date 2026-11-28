// Переименовать тестовые задачи Jira в «[тест, удалить] …».
import { DevelonicaBrowser } from '../src/connectors/develonica.ts'

const marker = '[тест, удалить]'
const b = new DevelonicaBrowser()
for (const key of process.argv.slice(2)) {
  try {
    const issue = (await b.request('jira', `/rest/api/2/issue/${key}?fields=summary`)) as { fields: { summary: string } }
    const summary = issue.fields.summary.startsWith(marker) ? issue.fields.summary : `${marker} ${issue.fields.summary}`
    await b.request('jira', `/rest/api/2/issue/${key}`, { method: 'PUT', body: { fields: { summary } } })
    console.log(key, '→', summary)
  } catch (e) {
    console.log(key, 'ошибка:', e instanceof Error ? e.message : String(e))
  }
}
await b.close()
