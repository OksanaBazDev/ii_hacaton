// Проверка доступности корпоративных Jira/Confluence по найденным конфигам.
import { readFileSync, existsSync } from 'node:fs'

interface Creds { base: string; user: string; password: string; source: string }

function parseEnv(path: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('#') || !t.includes('=')) continue
    const i = t.indexOf('=')
    const key = t.slice(0, i).trim()
    const value = t.slice(i + 1).trim().replace(/^["']|["']$/g, '')
    out[key] = value
  }
  return out
}

const JIRA_FILES = [
  'C:\\Users\\IKotelnikov\\Desktop\\Projects\\ai-pipeline-agent-tools-orchestrator\\.env.jira',
  'C:\\Users\\IKotelnikov\\Desktop\\Projects\\ai-pipeline-agent-tools-orchestrator-remote\\.env.jira',
]
const CONFLUENCE_FILES = [
  'C:\\Users\\IKotelnikov\\Desktop\\Projects\\ai-pipeline-agent-tools-orchestrator-remote\\.env.confluence',
]

function pick(files: string[], baseKey: string, userKey: string, passKey: string): Creds | null {
  for (const file of files) {
    if (!existsSync(file)) continue
    const env = parseEnv(file)
    if (env[baseKey] && env[userKey] && env[passKey]) {
      return { base: env[baseKey].replace(/\/$/, ''), user: env[userKey], password: env[passKey], source: file }
    }
  }
  return null
}

async function probe(label: string, url: string, user: string, password: string): Promise<void> {
  const auth = Buffer.from(`${user}:${password}`).toString('base64')
  const started = Date.now()
  try {
    const res = await fetch(url, {
      headers: { authorization: `Basic ${auth}`, accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
    })
    const body = (await res.text()).slice(0, 200).replace(/\s+/g, ' ')
    console.log(`${label}: HTTP ${res.status} за ${Date.now() - started} мс · ${body}`)
  } catch (e) {
    console.log(`${label}: ошибка сети — ${e instanceof Error ? e.message : e}`)
  }
}

const jira = pick(JIRA_FILES, 'JIRA_BASE', 'JIRA_USER', 'JIRA_PASSWORD')
const confluence = pick(CONFLUENCE_FILES, 'CONFLUENCE_BASE', 'CONFLUENCE_USER', 'CONFLUENCE_PASSWORD')

if (jira) {
  console.log(`jira: ${jira.base} user=${jira.user} (${jira.source})`)
  await probe('jira myself', `${jira.base}/rest/api/2/myself`, jira.user, jira.password)
} else {
  console.log('jira: конфиг не найден')
}

if (confluence) {
  console.log(`confluence: ${confluence.base} user=${confluence.user} (${confluence.source})`)
  await probe('confluence content', `${confluence.base}/rest/api/content?limit=1`, confluence.user, confluence.password)
} else {
  console.log('confluence: конфиг не найден')
}
