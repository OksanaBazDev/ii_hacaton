// FILE: workplace/src/connectors/develonica.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Доступ к Jira/Confluence Девелоники через браузер (WAF не пускает curl/python/node).
//   SCOPE: запуск Chrome по CDP, вход в оба хоста, GET/POST запросы от лица сессии.
//   DEPENDS: Chrome, naimix/.gitfluence/targets/*.yaml (креды)
//   LINKS: docs/atlassian-access.md
// END_MODULE_CONTRACT

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const YAML = 'C:\\Users\\IKotelnikov\\Desktop\\Projects\\naimix\\.gitfluence\\targets\\develonica.yaml'

export interface DevelonicaCreds { user: string; password: string }

export function develonicaCreds(path = YAML): DevelonicaCreds {
  const text = readFileSync(path, 'utf8')
  const user = /username:\s*"?([^"\n]+)"?/.exec(text)?.[1]?.trim() ?? ''
  const password = /password:\s*"?([^"\n]+)"?/.exec(text)?.[1]?.trim() ?? ''
  return { user, password }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

class Cdp {
  ws: WebSocket
  id = 0
  pending = new Map<number, (v: unknown) => void>()
  constructor(ws: WebSocket) {
    this.ws = ws
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown }
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)!(msg.result)
        this.pending.delete(msg.id)
      }
    }
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = ++this.id
    return new Promise((resolve) => {
      this.pending.set(id, resolve)
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval(expression: string): Promise<string> {
    const res = (await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })) as {
      result?: { value?: unknown; description?: string }
      exceptionDetails?: { exception?: { description?: string } }
    }
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? 'CDP eval failed')
    const value = res.result?.value
    return typeof value === 'string' ? value : JSON.stringify(value ?? res.result?.description ?? null)
  }
}

export interface BrowserRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  body?: unknown
}

export class DevelonicaBrowser {
  port: number
  profileDir: string
  private chrome: ChildProcess | null = null
  private cdp: Cdp | null = null
  private loggedIn = new Set<string>()
  private currentHost = ''

  constructor(opts: { port?: number; profileDir?: string } = {}) {
    this.port = opts.port ?? 9224
    this.profileDir = opts.profileDir ?? join(process.cwd(), '.tmp', 'dev-cdp')
  }

  async start(): Promise<void> {
    if (this.cdp) return
    mkdirSync(this.profileDir, { recursive: true })
    rmSync(join(this.profileDir, 'SingletonLock'), { force: true })
    this.chrome = spawn(CHROME, [
      '--headless=new', `--remote-debugging-port=${this.port}`, `--user-data-dir=${this.profileDir}`,
      '--no-first-run', '--disable-gpu', 'about:blank',
    ], { stdio: 'ignore' })

    let wsUrl = ''
    for (let i = 0; i < 40 && !wsUrl; i++) {
      try {
        const list = (await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl?: string }[]
        wsUrl = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? ''
      } catch {
        // порт ещё не поднялся
      }
      if (!wsUrl) await sleep(250)
    }
    if (!wsUrl) throw new Error('Develonica: CDP не поднялся')

    const ws = new WebSocket(wsUrl)
    await new Promise((r) => { ws.onopen = r })
    this.cdp = new Cdp(ws)
    await this.cdp.send('Page.enable')
    await this.cdp.send('Runtime.enable')
  }

  private async go(url: string): Promise<void> {
    await this.cdp!.send('Page.navigate', { url })
    this.currentHost = new URL(url).host
    await sleep(3500)
  }

  private async login(host: string, loginPath: string, postPath: string, checkPath: string, user: string, password: string): Promise<void> {
    if (this.loggedIn.has(host)) return
    await this.go(`https://${host}${loginPath}`)
    const result = await this.cdp!.eval(`(async () => {
      const page = await fetch('${loginPath}', { credentials: 'include' });
      const html = await page.text();
      const token = (html.match(/name="atl_token" value="([^"]+)"/) || [])[1] || '';
      const body = new URLSearchParams({ os_username: ${JSON.stringify(user)}, os_password: ${JSON.stringify(password)}, atl_token: token, login: '${host.startsWith('jira') ? 'Log In' : 'Войти'}' });
      const res = await fetch('${postPath}', { method: 'POST', body, credentials: 'include' });
      const check = await fetch('${checkPath}', { credentials: 'include', headers: { accept: 'application/json' } });
      return JSON.stringify({ status: res.status, check: check.status });
    })()`)
    const parsed = JSON.parse(result) as { status: number; check: number }
    if (parsed.status >= 400 || parsed.check >= 400) throw new Error(`Develonica: вход на ${host} не удался (${parsed.status}/${parsed.check})`)
    this.loggedIn.add(host)
  }

  async request(host: 'jira' | 'conf', path: string, opts: BrowserRequest = {}): Promise<unknown> {
    await this.start()
    const creds = develonicaCreds()
    const base = host === 'jira' ? 'jira.develonica.group' : 'conf.develonica.group'
    if (this.currentHost !== base) {
      await this.go(`https://${base}/`)
    }
    await this.login(
      base,
      host === 'jira' ? '/login.jsp' : '/login.action',
      host === 'jira' ? '/login.jsp' : '/dologin.action',
      host === 'jira' ? '/rest/api/2/myself' : '/rest/api/user/current',
      creds.user,
      creds.password,
    )
    const method = opts.method ?? 'GET'
    const body = opts.body ? JSON.stringify(opts.body) : null
    const expr = `(async () => {
      const r = await fetch(${JSON.stringify(path)}, {
        method: ${JSON.stringify(method)}, credentials: 'include',
        headers: { accept: 'application/json'${body ? ", 'content-type': 'application/json'" : ''} },
        ${body ? `body: ${JSON.stringify(body)},` : ''}
      });
      const text = await r.text();
      return JSON.stringify({ status: r.status, body: text });
    })()`
    const raw = await this.cdp!.eval(expr)
    const parsed = JSON.parse(raw) as { status: number; body: string }
    if (parsed.status >= 400) throw new Error(`Develonica ${host} ${path}: HTTP ${parsed.status} ${parsed.body.slice(0, 200)}`)
    try {
      return JSON.parse(parsed.body)
    } catch {
      return parsed.body
    }
  }

  async close(): Promise<void> {
    this.cdp?.ws.close()
    this.cdp = null
    this.chrome?.kill()
    this.chrome = null
  }
}
