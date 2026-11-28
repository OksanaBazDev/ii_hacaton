// FILE: workplace/src/connectors/graph.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Microsoft Graph: почта, отправка, календарь (Outlook) по OAuth2-токену.
//   SCOPE: загрузка/обновление токена, список писем, sendMail, список и создание событий.
//   DEPENDS: node:fs, .secrets/graph.json (device-code auth)
//   LINKS: scripts/graph-auth.ts, docs/demo-stand.md
// END_MODULE_CONTRACT

import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const TOKEN_FILE = process.env.GRAPH_TOKEN_FILE ?? '.secrets/graph.json'
const GRAPH = 'https://graph.microsoft.com/v1.0'

interface StoredToken {
  clientId: string
  scope: string
  accessToken: string
  refreshToken?: string
  expiresAt: number
}

export function graphConfigured(): boolean {
  return existsSync(TOKEN_FILE)
}

function loadToken(): StoredToken {
  return JSON.parse(readFileSync(TOKEN_FILE, 'utf8')) as StoredToken
}

function saveToken(token: StoredToken): void {
  writeFileSync(TOKEN_FILE, JSON.stringify(token, null, 2), 'utf8')
}

async function accessToken(): Promise<string> {
  const token = loadToken()
  if (token.accessToken && token.expiresAt - 60_000 > Date.now()) return token.accessToken
  if (!token.refreshToken) throw new Error('graph: нет refresh_token, пройди device-code заново')
  const res = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: token.clientId,
      refresh_token: token.refreshToken,
      scope: token.scope,
    }),
  })
  const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string }
  if (!data.access_token) throw new Error(`graph refresh: ${data.error ?? res.status} ${data.error_description ?? ''}`)
  token.accessToken = data.access_token
  if (data.refresh_token) token.refreshToken = data.refresh_token
  token.expiresAt = Date.now() + (data.expires_in ?? 3600) * 1000
  saveToken(token)
  return token.accessToken
}

async function graph<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await accessToken()
  const res = await fetch(`${GRAPH}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  })
  if (!res.ok) throw new Error(`graph ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`)
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

export interface GraphMessage {
  id: string
  subject: string
  bodyPreview: string
  receivedDateTime: string
  from?: { emailAddress?: { name?: string; address?: string } }
  toRecipients?: { emailAddress?: { address?: string } }[]
}

export async function graphMe(): Promise<{ displayName?: string; mail?: string; userPrincipalName?: string }> {
  return graph('/me?$select=displayName,mail,userPrincipalName')
}

export async function listMessages(top = 20): Promise<GraphMessage[]> {
  const data = await graph<{ value: GraphMessage[] }>(`/me/messages?$top=${top}&$select=id,subject,bodyPreview,receivedDateTime,from,toRecipients&$orderby=receivedDateTime desc`)
  return data.value ?? []
}

export async function sendMail(input: { to: string; subject: string; body: string }): Promise<void> {
  await graph('/me/sendMail', {
    method: 'POST',
    body: JSON.stringify({
      message: {
        subject: input.subject,
        body: { contentType: 'Text', content: input.body },
        toRecipients: input.to.split(',').map((email) => ({ emailAddress: { address: email.trim() } })),
      },
      saveToSentItems: true,
    }),
  })
}

export interface GraphEvent {
  id: string
  subject: string
  start: { dateTime: string; timeZone?: string }
  end: { dateTime: string; timeZone?: string }
  attendees?: { emailAddress?: { address?: string; name?: string } }[]
  organizer?: { emailAddress?: { address?: string; name?: string } }
  bodyPreview?: string
}

export async function listCalendar(fromIso: string, toIso: string): Promise<GraphEvent[]> {
  const data = await graph<{ value: GraphEvent[] }>(
    `/me/calendarView?startDateTime=${encodeURIComponent(fromIso)}&endDateTime=${encodeURIComponent(toIso)}&$top=100&$select=id,subject,start,end,attendees,organizer,bodyPreview`,
  )
  return data.value ?? []
}

export async function createCalendarEvent(input: { subject: string; start: string; end: string; body?: string; attendees?: string[] }): Promise<GraphEvent> {
  return graph('/me/events', {
    method: 'POST',
    body: JSON.stringify({
      subject: input.subject,
      start: { dateTime: input.start, timeZone: 'Europe/Moscow' },
      end: { dateTime: input.end, timeZone: 'Europe/Moscow' },
      body: { contentType: 'Text', content: input.body ?? '' },
      ...(input.attendees?.length
        ? { attendees: input.attendees.map((email) => ({ emailAddress: { address: email }, type: 'required' })) }
        : {}),
    }),
  })
}
