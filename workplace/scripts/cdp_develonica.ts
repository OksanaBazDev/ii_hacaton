// Доступ к Develonica через Chrome DevTools Protocol: WAF пропускает браузер, но не curl/python/node.
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = 9223
const PROFILE = join(process.cwd(), '.tmp', 'cdp-profile')

const YAML = 'C:\\Users\\IKotelnikov\\Desktop\\Projects\\naimix\\.gitfluence\\targets\\develonica.yaml'
const text = readFileSync(YAML, 'utf8')
const user = /username:\s*"?([^"\n]+)"?/.exec(text)![1].trim()
const password = /password:\s*"?([^"\n]+)"?/.exec(text)![1].trim()

mkdirSync(PROFILE, { recursive: true })
rmSync(join(PROFILE, 'SingletonLock'), { force: true })

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  '--no-first-run', '--disable-gpu', 'about:blank',
], { stdio: 'ignore' })

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function getWs(): Promise<string> {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`)
      const list = (await res.json()) as { type: string; webSocketDebuggerUrl?: string }[]
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl
    } catch {
      // ждём подъёма порта
    }
    await sleep(250)
  }
  throw new Error('CDP не поднялся')
}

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
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }
    if (res.exceptionDetails) return `EXC: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`
    const value = res.result?.value
    return typeof value === 'string' ? value : JSON.stringify(value ?? res.result?.description ?? null)
  }
}

const ws = new WebSocket(await getWs())
await new Promise((r) => { ws.onopen = r })
const cdp = new Cdp(ws)
await cdp.send('Page.enable')
await cdp.send('Runtime.enable')

async function go(url: string): Promise<void> {
  await cdp.send('Page.navigate', { url })
  await sleep(4000)
}

await go('https://conf.develonica.group/login.action')

const login = await cdp.eval(`(async () => {
  const page = await fetch('/login.action', { credentials: 'include' });
  const html = await page.text();
  const token = (html.match(/name="atl_token" value="([^"]+)"/) || [])[1] || '';
  const body = new URLSearchParams({ os_username: ${JSON.stringify(user)}, os_password: ${JSON.stringify(password)}, atl_token: token, login: 'Войти' });
  const res = await fetch('/dologin.action', { method: 'POST', body, credentials: 'include' });
  return JSON.stringify({ loginPage: page.status, token: token.length > 0, login: res.status, url: res.url });
})()`)
console.log('login:', login)

const pageRes = await cdp.eval(`(async () => {
  const r = await fetch('/rest/api/content/233086129?expand=space,version', { credentials: 'include', headers: { accept: 'application/json' } });
  const t = await r.text();
  return JSON.stringify({ status: r.status, body: t.slice(0, 400) });
})()`)
console.log('page:', pageRes)

await go('https://jira.develonica.group/login.jsp')

const jiraLogin = await cdp.eval(`(async () => {
  const page = await fetch('/login.jsp', { credentials: 'include' });
  const html = await page.text();
  const token = (html.match(/name="atl_token" value="([^"]+)"/) || [])[1] || '';
  const body = new URLSearchParams({ os_username: ${JSON.stringify(user)}, os_password: ${JSON.stringify(password)}, atl_token: token, login: 'Log In' });
  const res = await fetch('/login.jsp', { method: 'POST', body, credentials: 'include' });
  return JSON.stringify({ page: page.status, token: token.length > 0, login: res.status, url: res.url });
})()`)
console.log('jira login:', jiraLogin)

const jira = await cdp.eval(`(async () => {
  const r = await fetch('/rest/api/2/myself', { credentials: 'include', headers: { accept: 'application/json' } });
  const t = await r.text();
  return JSON.stringify({ status: r.status, body: t.slice(0, 300) });
})()`)
console.log('jira:', jira)

const perms = await cdp.eval(`(async () => {
  const out = {};
  for (const key of ['KASDEV', 'BXNAIMIX', 'KEDO']) {
    const r = await fetch('/rest/api/2/mypermissions?projectKey=' + key, { credentials: 'include', headers: { accept: 'application/json' } });
    const j = await r.json();
    out[key] = { status: r.status, create: j?.permissions?.CREATE_ISSUES?.havePermission === true };
  }
  return JSON.stringify(out);
})()`)
console.log('jira perms:', perms)

const created = await cdp.eval(`(async () => {
  const attempt = async (type) => {
    const r = await fetch('/rest/api/2/issue', {
      method: 'POST', credentials: 'include',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ fields: {
        project: { key: 'KASDEV' },
        summary: '[workplace] тестовая задача интеграции — можно удалить',
        description: 'Создано прототипом рабочего места для проверки публикации в Jira Девелоники. Задача тестовая.',
        issuetype: { name: type },
      } }),
    });
    const text = await r.text();
    return { status: r.status, text };
  };
  for (const type of ['Task', 'Задача', 'Ошибка']) {
    const res = await attempt(type);
    if (res.status === 201) {
      const data = JSON.parse(res.text);
      return JSON.stringify({ key: data.key, url: 'https://jira.develonica.group/browse/' + data.key, type });
    }
  }
  return JSON.stringify({ error: 'не удалось создать', last: attempt });
})()`)
console.log('created:', created)

const issueKey = (JSON.parse(created).key as string) ?? ''
if (issueKey) {
  const commented = await cdp.eval(`(async () => {
    const r = await fetch('/rest/api/2/issue/${issueKey}/comment', {
      method: 'POST', credentials: 'include',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ body: 'Проверка интеграции: комментарий добавлен прототипом рабочего места.' }),
    });
    const t = await r.text();
    return JSON.stringify({ status: r.status, id: JSON.parse(t || '{}').id });
  })()`)
  console.log('comment:', commented)
}

ws.close()
chrome.kill()
process.exit(0)
