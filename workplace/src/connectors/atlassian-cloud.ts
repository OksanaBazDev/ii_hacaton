// FILE: workplace/src/connectors/atlassian-cloud.ts
// VERSION: 1.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Jira/Confluence Cloud через REST API и внешний прокси (curl), без корпоративного VPN.
//   SCOPE: проверка токена, проекты и поиск Jira, страницы и поиск Confluence.
//   DEPENDS: curl, ATLASSIAN_BASE (Jira), ATLASSIAN_CONFLUENCE_BASE (Confluence), ATLASSIAN_USER/TOKEN/PROXY
//   LINKS: src/server.ts
// END_MODULE_CONTRACT

import { execFileSync } from 'node:child_process'

export interface AtlassianCloudConfig {
  jiraBase: string
  confluenceBase: string
  user: string
  hasToken: boolean
  proxy: string
}

export function atlassianConfig(): AtlassianCloudConfig {
  const jira = (process.env.ATLASSIAN_BASE ?? '').replace(/\/+$/, '')
  const confluence = (process.env.ATLASSIAN_CONFLUENCE_BASE ?? (jira ? `${jira}/wiki` : '')).replace(/\/+$/, '')
  return {
    jiraBase: jira,
    confluenceBase: confluence,
    user: process.env.ATLASSIAN_USER ?? '',
    hasToken: Boolean(process.env.ATLASSIAN_TOKEN),
    proxy: process.env.ATLASSIAN_PROXY ?? '',
  }
}

export function atlassianRequest(base: string, path: string, init: { method?: string; body?: unknown } = {}): unknown {
  return call(base, path, init)
}

function call(base: string, path: string, init: { method?: string; body?: unknown } = {}): unknown {
  const cfg = atlassianConfig()
  if (!base || !cfg.user || !process.env.ATLASSIAN_TOKEN) throw new Error('atlassian: не заданы BASE/USER/TOKEN')
  const auth = Buffer.from(`${cfg.user}:${process.env.ATLASSIAN_TOKEN}`).toString('base64')
  const args = ['-sS', '--max-time', '40', '-X', init.method ?? 'GET', '-H', `authorization: Basic ${auth}`, '-H', 'accept: application/json']
  if (cfg.proxy) args.push('--proxy', cfg.proxy)
  if (init.body !== undefined) args.push('-H', 'content-type: application/json', '--data-binary', JSON.stringify(init.body))
  args.push(`${base}${path}`)
  const out = execFileSync('curl', args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })

  if (!out.trim()) return null
  try {
    return JSON.parse(out)
  } catch {
    throw new Error(`atlassian: не JSON: ${out.slice(0, 200)}`)
  }
}

export async function atlassianMyself(): Promise<unknown> {
  return call(atlassianConfig().jiraBase, '/rest/api/3/myself')
}

export async function jiraProjects(): Promise<{ values?: { id: string; key: string; name: string }[] }> {
  return call(atlassianConfig().jiraBase, '/rest/api/3/project/search?maxResults=50') as { values?: { id: string; key: string; name: string }[] }
}

export async function jiraSearch(jql: string, limit = 20): Promise<unknown> {
  return call(atlassianConfig().jiraBase, '/rest/api/3/search/jql', {
    method: 'POST',
    body: { jql, maxResults: limit, fields: ['summary', 'status', 'assignee', 'duedate', 'priority', 'project'] },
  })
}

export async function jiraCreateIssue(input: { summary: string; description?: string; projectKey?: string }): Promise<{ key: string; id: string }> {
  const body = {
    fields: {
      project: { key: input.projectKey ?? 'KAN' },
      summary: input.summary,
      issuetype: { name: 'Задача' },
      ...(input.description
        ? {
            description: {
              type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: input.description }] }],
            },
          }
        : {}),
    },
  }
  return call(atlassianConfig().jiraBase, '/rest/api/3/issue', { method: 'POST', body }) as { key: string; id: string }
}

export async function jiraUpdateIssue(key: string, summary: string): Promise<void> {
  await call(atlassianConfig().jiraBase, `/rest/api/3/issue/${encodeURIComponent(key)}`, {
    method: 'PUT', body: { fields: { summary } },
  })
}

export async function jiraTransitions(key: string): Promise<{ transitions?: { id: string; name: string }[] }> {
  return call(atlassianConfig().jiraBase, `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`) as { transitions?: { id: string; name: string }[] }
}

export async function jiraIssueStatus(key: string): Promise<string | null> {
  try {
    const data = await call(atlassianConfig().jiraBase, `/rest/api/3/issue/${encodeURIComponent(key)}?fields=status`) as {
      fields?: { status?: { name?: string } }
    }
    return data.fields?.status?.name ?? null
  } catch {
    return null
  }
}

export async function jiraTransition(key: string, statusName: string): Promise<boolean> {
  const current = await jiraIssueStatus(key)
  if (current && current.toLowerCase() === statusName.toLowerCase()) return true
  const data = await jiraTransitions(key)
  const target = (data.transitions ?? []).find((t) => t.name.toLowerCase() === statusName.toLowerCase())
  if (!target) return false
  await call(atlassianConfig().jiraBase, `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, {
    method: 'POST', body: { transition: { id: target.id } },
  })
  return true
}

export async function jiraIssue(key: string): Promise<unknown> {
  return call(atlassianConfig().jiraBase, `/rest/api/3/issue/${encodeURIComponent(key)}`)
}

export async function confluenceSearch(query: string, limit = 10): Promise<unknown> {
  return call(atlassianConfig().confluenceBase, `/rest/api/content/search?cql=${encodeURIComponent(`text ~ "${query}"`)}&limit=${limit}&expand=space,version`)
}

export async function confluencePages(limit = 50): Promise<{ results?: { id: string; title: string; type: string; space?: { key?: string } }[]; size?: number }> {
  return call(atlassianConfig().confluenceBase, `/rest/api/content?type=page&limit=${limit}&expand=space,version`) as { results?: { id: string; title: string; type: string; space?: { key?: string } }[]; size?: number }
}

export async function confluencePage(id: string): Promise<unknown> {
  return call(atlassianConfig().confluenceBase, `/rest/api/content/${encodeURIComponent(id)}?expand=body.storage,space,version`)
}
