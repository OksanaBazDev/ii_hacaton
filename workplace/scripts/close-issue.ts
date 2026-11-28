// Закрыть тестовую задачу Jira Девелоники (id перехода ищется по имени).
import { DevelonicaBrowser } from '../src/connectors/develonica.ts'

const b = new DevelonicaBrowser()
for (const key of process.argv.slice(2)) {
  const list = (await b.request('jira', `/rest/api/2/issue/${key}/transitions`)) as {
    transitions: { id: string; name: string }[]
  }
  const done = list.transitions.find((t) => /done|closed|готово|закрыт/i.test(t.name))
  if (!done) {
    console.log(key, 'нет перехода закрытия:', list.transitions.map((t) => t.name).join(', '))
  } else {
    await b.request('jira', `/rest/api/2/issue/${key}/transitions`, { method: 'POST', body: { transition: { id: done.id } } })
    console.log(key, 'закрыта через', done.name)
  }
}
await b.close()
