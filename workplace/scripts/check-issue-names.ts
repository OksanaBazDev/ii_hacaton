import { DevelonicaBrowser } from '../src/connectors/develonica.ts'
const b = new DevelonicaBrowser()
for (const key of ['DVLENGEXL-348','DVLENGEXL-349','DVLENGEXL-350','DVLENGEXL-351','DVLENGEXL-352']) {
  const issue = await b.request('jira', `/rest/api/2/issue/${key}?fields=summary,status`) as { fields: { summary: string; status: { name: string } } }
  const ok = issue.fields.summary.startsWith('[тест, удалить]')
  console.log(key, ok ? 'OK' : 'BAD', issue.fields.status.name, 'len=' + issue.fields.summary.length)
}
await b.close()
