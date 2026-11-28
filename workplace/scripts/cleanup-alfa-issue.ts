// Удаление тестовых артефактов: Альфа-Jira и календарь Девелоники.
import { AtlassianClient } from '../src/connectors/atlassian.ts'

const client = new AtlassianClient()
try {
  console.log('удаление AUTOTESTS-14396:', JSON.stringify(await client.deleteIssue('AUTOTESTS-14396')))
} catch (e) {
  console.log('AUTOTESTS-14396:', e instanceof Error ? e.message : e)
}
