// Закрытие тестовой задачи в Девелонике (удалять права нет) + полный список проектов.
import { DevelonicaBrowser } from '../src/connectors/develonica.ts'

const b = new DevelonicaBrowser()

try {
  await b.request('jira', '/rest/api/2/issue/KASDEV-4864/transitions', { method: 'POST', body: { transition: { id: '51' } } })
  const issue = (await b.request('jira', '/rest/api/2/issue/KASDEV-4864')) as { fields: { status: { name: string } } }
  console.log('KASDEV-4864 статус:', issue.fields.status.name)
} catch (e) {
  console.log('закрытие:', e instanceof Error ? e.message : e)
}

const projects = (await b.request('jira', '/rest/api/2/project')) as { key: string; name: string }[]
console.log('проекты Jira:')
for (const p of projects) console.log(` ${p.key} | ${p.name}`)

const dtcq = await b.request('conf', '/rest/api/space/DTCQ').catch((e) => `ошибка: ${e.message}`)
console.log('DTCQ:', JSON.stringify(dtcq).slice(0, 200))
await b.close()
