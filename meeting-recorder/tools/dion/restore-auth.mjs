// Восстановление auth-кук Dion из зашифрованного vault (DPAPI) в профиль бота.
import { execFileSync } from 'node:child_process'

const VAULT = 'C:\\Users\\IKotelnikov\\Desktop\\Projects\\meeting-recorder\\data\\auth\\dion.cookies.enc'
const PORT = Number(process.env.BOT_PORT || 9333)

const ps = `Add-Type -AssemblyName System.Security;
$b=[IO.File]::ReadAllBytes('${VAULT}');
$d=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);
[Console]::Out.Write([Text.Encoding]::UTF8.GetString($d))`
const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' })
const parsed = JSON.parse(raw)
const cookies = (parsed.cookies || []).map((c) => ({
  name: c.name,
  value: c.value,
  domain: c.domain,
  path: c.path || '/',
  secure: Boolean(c.secure),
  httpOnly: Boolean(c.httpOnly),
  sameSite: c.sameSite === 'no_restriction' ? 'None' : c.sameSite === 'lax' ? 'Lax' : 'Strict',
  expires: c.session ? -1 : c.expires,
}))

const ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()
const ws = new WebSocket(ver.webSocketDebuggerUrl)
let id = 1
const pending = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id)
    pending.delete(m.id)
    m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result)
  }
}
await new Promise((r) => (ws.onopen = r))
const call = (method, params = {}) => new Promise((resolve, reject) => {
  const i = id++
  pending.set(i, { resolve, reject })
  ws.send(JSON.stringify({ id: i, method, params }))
})
const existing = await call('Storage.getCookies')
const keep = existing.cookies.filter((c) => !c.domain.includes('dion.vc'))
await call('Storage.clearCookies')
if (keep.length) await call('Storage.setCookies', { cookies: keep })
await call('Storage.setCookies', { cookies })
console.log('вставлено cookies Dion:', cookies.length, cookies.map((c) => c.name).join(','))
ws.close()
