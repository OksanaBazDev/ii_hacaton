// Удаление тестовых задач Jira Девелоники (если есть право на delete).
import { DevelonicaBrowser } from '../src/connectors/develonica.ts'

const b = new DevelonicaBrowser()
for (const key of process.argv.slice(2)) {
  try {
    const res = (await b.request('jira', `/rest/api/2/issue/${key}`, { method: 'DELETE' })) as unknown
    console.log(key, 'удалена:', JSON.stringify(res))
  } catch (e) {
    console.log(key, 'не удалилась:', e instanceof Error ? e.message : String(e))
  }
}
await b.close()
