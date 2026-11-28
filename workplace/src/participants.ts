// FILE: workplace/src/participants.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Читает профили участников из audio/ktalk.json встречи.
//   SCOPE: display_name, email, должность, домен организации.
//   DEPENDS: fs
//   LINKS: workplace-model.md §5
// END_MODULE_CONTRACT

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface Participant {
  displayName: string
  email?: string
  post?: string
  key?: string
  domain?: string
}

export function domainOf(email: string | undefined): string | undefined {
  if (!email || !email.includes('@')) return undefined
  return email.split('@')[1].toLowerCase()
}

export function readParticipants(folder: string): Participant[] {
  const path = join(folder, 'audio', 'ktalk.json')
  if (!existsSync(path)) return []
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as {
      participants?: { display_name?: string; email?: string; post?: string; key?: string }[]
    }
    return (raw.participants ?? [])
      .filter((p) => p.display_name)
      .map((p) => ({
        displayName: p.display_name as string,
        email: p.email,
        post: p.post,
        key: p.key,
        domain: domainOf(p.email),
      }))
  } catch {
    return []
  }
}

// Домен почты → тенант. Расширяется по мере появления новых организаций.
const DOMAIN_TENANT: Record<string, string> = {
  'develonica.ru': 'develonica',
  'alfabank.ru': 'alfa',
  'alfa.ru': 'alfa',
}

export function tenantByDomain(domains: string[]): string | null {
  for (const d of domains) {
    const tenant = DOMAIN_TENANT[d]
    if (tenant) return tenant
  }
  return null
}
