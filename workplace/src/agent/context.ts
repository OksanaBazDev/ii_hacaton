// FILE: workplace/src/agent/context.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Контекст из Confluence для черновика решения.
//   SCOPE: поиск страниц по теме задачи, отбор верхних, сборка текста для промпта.
//   DEPENDS: src/connectors/atlassian.ts
//   LINKS: docs/spec.md §6.2, docs/atlassian-access.md
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { getIntegration } from '../core/integrations.ts'

export interface PageHit {
  id: string
  title: string
  type?: string
}

export interface ContextSource {
  search(cql: string): Promise<unknown>
}

export function buildCql(query: string, space?: string): string {
  const cleaned = query.replace(/["\\]/g, ' ').trim().slice(0, 120)
  const prefix = space ? `space=${space} and ` : ''
  return `${prefix}type=page and text ~ "${cleaned}"`
}

export async function findContextPages(client: ContextSource, query: string, limit = 3, space = process.env.CONFLUENCE_SPACE): Promise<PageHit[]> {
  const res = (await client.search(buildCql(query, space))) as { pages?: PageHit[] }
  return (res.pages ?? []).slice(0, limit)
}

export function renderContext(pages: PageHit[]): string {
  if (pages.length === 0) return ''
  return `Полезные страницы Confluence (могут помочь):\n${pages.map((p) => `- ${p.title} (id ${p.id})`).join('\n')}`
}

export async function tenantConfluenceContext(db: Db, tenantId: string, query: string, limit = 3): Promise<string> {
  const integration = getIntegration(db, tenantId, 'confluence')
  if (!integration) return ''
  const space = integration.target ?? undefined

  if (integration.system === 'develonica') {
    const { DevelonicaRest } = await import('../connectors/develonica-rest.ts')
    const rest = new DevelonicaRest({ host: 'conf' })
    const cql = encodeURIComponent(buildCql(query, space))
    const res = (await rest.request(`/rest/api/content/search?limit=${limit}&cql=${cql}`)) as { results?: PageHit[] }
    return renderContext((res.results ?? []).slice(0, limit))
  }

  const { AtlassianClient } = await import('../connectors/atlassian.ts')
  const client = new AtlassianClient()
  const res = (await client.confluenceSearch(buildCql(query, space))) as { pages?: PageHit[] }
  return renderContext((res.pages ?? []).slice(0, limit))
}
