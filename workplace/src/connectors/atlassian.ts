// FILE: workplace/src/connectors/atlassian.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Чтение Jira/Confluence закрытого контура через VPN-контейнер.
//   SCOPE: разбор env-конфигов, запуск python-скрипта в контейнере, JSON-ответы.
//   DEPENDS: docker CLI, vendor/atlassian_bridge/atlassian.py
//   LINKS: docs/reuse-map.md, docs/progress.md
// END_MODULE_CONTRACT

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(here, '..', '..', 'vendor', 'atlassian_bridge', 'atlassian.py')

const DEFAULT_JIRA_ENV = 'C:\\Users\\IKotelnikov\\Desktop\\Projects\\ai-pipeline-agent-tools-orchestrator\\.env.jira'
const DEFAULT_CONFLUENCE_ENV = 'C:\\Users\\IKotelnikov\\Desktop\\Projects\\ai-pipeline-agent-tools-orchestrator-remote\\.env.confluence'

export interface AtlassianCreds {
  base: string
  user: string
  password: string
}

export function parseEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('#') || !t.includes('=')) continue
    const i = t.indexOf('=')
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, '')
  }
  return out
}

export function jiraCreds(path = process.env.ATLASSIAN_JIRA_ENV ?? DEFAULT_JIRA_ENV): AtlassianCreds | null {
  const env = parseEnvFile(path)
  if (!env.JIRA_BASE) return null
  return { base: env.JIRA_BASE, user: env.JIRA_USER, password: env.JIRA_PASSWORD }
}

export function confluenceCreds(path = process.env.ATLASSIAN_CONFLUENCE_ENV ?? DEFAULT_CONFLUENCE_ENV): AtlassianCreds | null {
  const env = parseEnvFile(path)
  if (!env.CONFLUENCE_BASE) return null
  return { base: env.CONFLUENCE_BASE, user: env.CONFLUENCE_USER, password: env.CONFLUENCE_PASSWORD }
}

function runInVpn(creds: AtlassianCreds, action: string, query: string, container: string): Promise<unknown> {
  const script = readFileSync(SCRIPT, 'utf8')
  return new Promise((resolve, reject) => {
    const child = execFile(
      'docker',
      ['exec', '-i', '-e', `JB=${creds.base}`, '-e', `JU=${creds.user}`, '-e', `JP=${creds.password}`, '-e', `ACTION=${action}`, '-e', `QUERY=${query}`, container, 'python3', '-'],
      { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && !stdout) return reject(new Error(stderr || err.message))
        try {
          resolve(JSON.parse(stdout.trim().split(/\r?\n/).pop() ?? '{}'))
        } catch {
          reject(new Error(`atlassian: не JSON: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}`))
        }
      },
    )
    child.stdin?.write(script)
    child.stdin?.end()
  })
}

export class AtlassianClient {
  container: string
  constructor(opts: { container?: string } = {}) {
    this.container = opts.container ?? process.env.ATLASSIAN_CONTAINER ?? 'alfa-vpn-vpn-1'
  }

  async jiraMyself(): Promise<unknown> {
    const creds = jiraCreds()
    if (!creds) throw new Error('нет конфига Jira')
    return runInVpn(creds, 'jira_myself', '', this.container)
  }

  async jiraSearch(jql: string): Promise<unknown> {
    const creds = jiraCreds()
    if (!creds) throw new Error('нет конфига Jira')
    return runInVpn(creds, 'jira_search', jql, this.container)
  }

  async jiraProjects(): Promise<{ key: string; name: string }[]> {
    const creds = jiraCreds()
    if (!creds) throw new Error('нет конфига Jira')
    const res = (await runInVpn(creds, 'jira_projects', '', this.container)) as { projects?: { key: string; name: string }[] }
    return res.projects ?? []
  }

  async canCreateIssue(projectKey: string): Promise<boolean> {
    const creds = jiraCreds()
    if (!creds) throw new Error('нет конфига Jira')
    const res = (await runInVpn(creds, 'jira_permissions', projectKey, this.container)) as { create?: boolean }
    return res.create === true
  }

  async confluenceSearch(cql: string): Promise<unknown> {
    const creds = confluenceCreds()
    if (!creds) throw new Error('нет конфига Confluence')
    return runInVpn(creds, 'confluence_search', cql, this.container)
  }

  async closeIssue(issueKey: string): Promise<unknown> {
    const creds = jiraCreds()
    if (!creds) throw new Error('нет конфига Jira')
    const script = readFileSync(SCRIPT, 'utf8')
    return new Promise((resolve, reject) => {
      const child = execFile(
        'docker',
        ['exec', '-i', '-e', `JB=${creds.base}`, '-e', `JU=${creds.user}`, '-e', `JP=${creds.password}`,
          '-e', 'ACTION=jira_close', '-e', `ISSUE=${issueKey}`, this.container, 'python3', '-'],
        { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err && !stdout) return reject(new Error(stderr || err.message))
          try {
            resolve(JSON.parse(stdout.trim().split(/\r?\n/).pop() ?? '{}'))
          } catch {
            reject(new Error(`atlassian: не JSON: ${stdout.slice(0, 200)}`))
          }
        },
      )
      child.stdin?.write(script)
      child.stdin?.end()
    })
  }

  async deleteIssue(issueKey: string): Promise<unknown> {
    const creds = jiraCreds()
    if (!creds) throw new Error('нет конфига Jira')
    const script = readFileSync(SCRIPT, 'utf8')
    return new Promise((resolve, reject) => {
      const child = execFile(
        'docker',
        ['exec', '-i', '-e', `JB=${creds.base}`, '-e', `JU=${creds.user}`, '-e', `JP=${creds.password}`,
          '-e', 'ACTION=jira_delete', '-e', `ISSUE=${issueKey}`, this.container, 'python3', '-'],
        { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err && !stdout) return reject(new Error(stderr || err.message))
          try {
            resolve(JSON.parse(stdout.trim().split(/\r?\n/).pop() ?? '{}'))
          } catch {
            reject(new Error(`atlassian: не JSON: ${stdout.slice(0, 200)}`))
          }
        },
      )
      child.stdin?.write(script)
      child.stdin?.end()
    })
  }

  async createIssue(input: { projectKey: string; summary: string; description: string; issueType?: string }): Promise<unknown> {
    const creds = jiraCreds()
    if (!creds) throw new Error('нет конфига Jira')
    const script = readFileSync(SCRIPT, 'utf8')
    return new Promise((resolve, reject) => {
      const child = execFile(
        'docker',
        ['exec', '-i',
          '-e', `JB=${creds.base}`, '-e', `JU=${creds.user}`, '-e', `JP=${creds.password}`,
          '-e', 'ACTION=jira_create', '-e', `PROJECT=${input.projectKey}`,
          '-e', `SUMMARY=${input.summary}`, '-e', `DESCRIPTION=${input.description}`,
          '-e', `ISSUETYPE=${input.issueType ?? 'Task'}`, this.container, 'python3', '-'],
        { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err && !stdout) return reject(new Error(stderr || err.message))
          try {
            resolve(JSON.parse(stdout.trim().split(/\r?\n/).pop() ?? '{}'))
          } catch {
            reject(new Error(`atlassian: не JSON: ${stdout.slice(0, 200)}`))
          }
        },
      )
      child.stdin?.write(script)
      child.stdin?.end()
    })
  }
}
