// Демонстрация доступа к Девелонике: задача KASDEV-4864, комментарии, переходы, Confluence DTCQ.
import { DevelonicaBrowser } from '../src/connectors/develonica.ts'

const b = new DevelonicaBrowser()
const key = process.argv[2] ?? 'KASDEV-4864'

const issue = (await b.request('jira', `/rest/api/2/issue/${key}`)) as {
  key: string; fields: { summary: string; status: { name: string }; comment?: { total: number } }
}
console.log('issue:', issue.key, '|', issue.fields.summary, '| статус:', issue.fields.status.name, '| комментариев:', issue.fields.comment?.total)

const transitions = (await b.request('jira', `/rest/api/2/issue/${key}/transitions`)) as { transitions: { id: string; name: string }[] }
console.log('переходы:', transitions.transitions.map((t) => `${t.id}:${t.name}`).join(', '))

const space = (await b.request('conf', '/rest/api/space/DTCQ')) as { key: string; name: string; homepage?: { id: string } }
console.log('space:', space.key, '|', space.name, '| home:', space.homepage?.id)

const search = (await b.request('conf', '/rest/api/content/search?limit=5&cql=' + encodeURIComponent('space=DTCQ and type=page'))) as {
  size: number; results: { id: string; title: string }[]
}
console.log('страниц в DTCQ:', search.size, search.results.map((p) => p.title).join(' · '))

await b.close()
