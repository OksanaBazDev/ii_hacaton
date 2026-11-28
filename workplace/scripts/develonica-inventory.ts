// Инвентаризация Девелоники: проекты Jira и пространства Confluence; удаление тестовой задачи.
import { DevelonicaBrowser } from '../src/connectors/develonica.ts'

const b = new DevelonicaBrowser()
const remove = process.argv.includes('--delete')

const projects = (await b.request('jira', '/rest/api/2/project')) as { key: string; name: string }[]
console.log('проектов Jira:', projects.length)
const match = projects.filter((p) => /DTCQ|технолог|ТОиК|обеспечен/i.test(`${p.key} ${p.name}`))
console.log('похожие на DTCQ:', match.map((p) => `${p.key} | ${p.name}`).join('\n') || '—')

const spaces = (await b.request('conf', '/rest/api/space?limit=100')) as { results: { key: string; name: string }[] }
console.log('пространств Confluence:', spaces.results.length)
console.log(spaces.results.slice(0, 15).map((s) => `${s.key} | ${s.name}`).join('\n'))

if (remove) {
  try {
    await b.request('jira', '/rest/api/2/issue/KASDEV-4864', { method: 'DELETE' })
    console.log('KASDEV-4864 удалена')
  } catch (e) {
    console.log('удаление KASDEV-4864:', e instanceof Error ? e.message : e)
  }
}

await b.close()
