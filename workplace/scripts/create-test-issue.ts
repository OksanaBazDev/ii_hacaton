// Создание тестовой задачи в Jira (Alfa, проект AUTOTESTS).
import { AtlassianClient } from '../src/connectors/atlassian.ts'

const projectKey = process.argv[2] ?? 'AUTOTESTS'
const client = new AtlassianClient()

const summary = '[workplace] тестовая задача интеграции — можно удалить'
const description = 'Создано прототипом рабочего места для проверки публикации. Задача тестовая, её можно удалить.'

for (const issueType of ['Task', 'Задача', 'Bug']) {
  const res = (await client.createIssue({ projectKey, summary, description, issueType })) as {
    key?: string; url?: string; error?: string; body?: string
  }
  console.log(issueType, '->', JSON.stringify(res).slice(0, 300))
  if (res.key) {
    console.log('создана:', res.key, res.url)
    break
  }
}
