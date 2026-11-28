// Локальный рендерер аватара: отдельный Chrome + Simli, отдаёт последний кадр по HTTP.
// Этим убираем Simli из Chrome, где идёт созвон.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { chromium, type Browser, type Page, type CDPSession } from 'playwright-core'

const PORT = Number(process.env.RENDERER_PORT ?? 8780)
const AVATAR = process.env.AVATAR_URL ?? 'http://127.0.0.1:8770'
const CHROME = process.env.CHROME_PATH ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const SDK = readFileSync(new URL('../vendor/avatar-demo/static/simli-client.js', import.meta.url), 'utf8')
const ENV = Object.fromEntries(
  readFileSync(new URL('../vendor/avatar-demo/.env', import.meta.url), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => {
      const i = l.indexOf('=')
      return [l.slice(0, i).trim(), l.slice(i + 1).trim()]
    }),
)

async function mintSimliToken() {
  const r = await fetch('https://api.simli.ai/compose/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-simli-api-key': ENV.SIMLI_API_KEY },
    body: JSON.stringify({
      faceId: ENV.SIMLI_FACE_ID,
      apiVersion: 'v2',
      audioInputFormat: 'pcm16',
      handleSilence: true,
      maxSessionLength: 1800,
      maxIdleTime: 120,
      streaming_width: Number(ENV.SIMLI_WIDTH ?? 1024),
      streaming_height: Number(ENV.SIMLI_HEIGHT ?? 576),
    }),
  })
  const data = (await r.json()) as { session_token?: string; detail?: string }
  if (!r.ok || !data.session_token) throw new Error(`simli token ${r.status}: ${data.detail ?? JSON.stringify(data)}`)
  return data.session_token
}

let browser: Browser | null = null
let page: Page | null = null
let cdp: CDPSession | null = null
let ws: WebSocket | null = null
let latest: Buffer | null = null
let lastFrameAt = 0
let keepalive: NodeJS.Timeout | null = null
let watchdog: NodeJS.Timeout | null = null
let frames = 0
let started = false
let error = ''
let videoSize = { w: 0, h: 0 }

const setup = (token: string) => `(async()=>{
  document.body.style.margin='0'; document.body.style.background='#0b0d10';
  const v=document.createElement('video'); v.autoplay=true; v.playsInline=true; v.muted=true;
  v.style.cssText='position:fixed;left:0;top:0;width:100vw;height:100vh;object-fit:cover;object-position:50% 50%;background:#0b0d10';
  const a=document.createElement('audio'); a.autoplay=true; a.muted=true;
  document.body.append(v,a);
  const c=new SimliBundle.SimliClient(${JSON.stringify(token)}, v, a, null, SimliBundle.LogLevel.WARN);
  let err=''; c.on('error',(e)=>err=String(e));
  window.__pcm=(b64)=>{const bin=atob(b64);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);c.sendAudioData(u)};
  window.__size=()=>({w:v.videoWidth,h:v.videoHeight,err});
  // непрерывная тишина 100 мс: Simli продолжает моргать и дышать в паузах
  const z64=btoa(String.fromCharCode.apply(null, Array(3200).fill(0)));
  setInterval(()=>{ try{ window.__pcm(z64) }catch(e){} },100);
  try { await Promise.race([c.start(), new Promise((_,r)=>setTimeout(()=>r(new Error('start timeout 30s')),30000))]); }
  catch(e){ return JSON.stringify({ok:false,error:e.message,err}) }
  await new Promise(r=>setTimeout(r,1000));
  return JSON.stringify({ok:true,w:v.videoWidth,h:v.videoHeight,err});
})()`

async function startRenderer() {
  if (started) return { started, frames, videoSize, error }
  error = ''
  try {
    browser = await chromium.launch({
      executablePath: CHROME,
      headless: true,
      args: [
        '--autoplay-policy=no-user-gesture-required',
        '--mute-audio',
        '--disable-extensions',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
      ],
    })
    page = await browser.newPage({ viewport: { width: 1024, height: 576 } })
    page.on('pageerror', (e) => { error = e.message.slice(0, 200) })
    await page.goto('about:blank')
    await page.addScriptTag({ content: SDK })

    const token = await mintSimliToken()
    const res = await page.evaluate((code) => (0, eval)(code) as Promise<string>, setup(token))
    const parsed = JSON.parse(res) as { ok: boolean; w?: number; h?: number; error?: string }
    if (!parsed.ok) throw new Error(parsed.error ?? 'Simli не стартовал')
    videoSize = { w: parsed.w ?? 0, h: parsed.h ?? 0 }

    const context = page.context()
    cdp = await context.newCDPSession(page)
    cdp.on('Page.screencastFrame', async (e: { data: string; sessionId: number }) => {
      latest = Buffer.from(e.data, 'base64')
      lastFrameAt = Date.now()
      frames++
      await cdp?.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {})
    })
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: 1024, maxHeight: 576, everyNthFrame: 1 })

    ws = new WebSocket(`${AVATAR.replace(/^http/, 'ws')}/ws`)
    ws.addEventListener('message', async (ev) => {
      try {
        const m = JSON.parse(String(ev.data))
        if (m.type === 'pcm' && m.data) await page?.evaluate((d) => (window as unknown as { __pcm: (x: string) => void }).__pcm(d), m.data)
      } catch (_) {}
    })
    ws.addEventListener('close', () => { ws = null })

    started = true
    // (keepalive теперь внутри страницы: непрерывная тишина 100 мс)
    // watchdog: перезапускаем только если кадров нет реально долго (а не по videoWidth)
    if (watchdog) clearInterval(watchdog)
    let restarting = false
    let zeroChecks = 0
    watchdog = setInterval(async () => {
      if (!started || restarting) return
      try {
        const size = await page?.evaluate(() => (window as unknown as { __size?: () => { w: number } }).__size?.() ?? { w: 0 }).catch(() => null)
        if (size && size.w === 0) zeroChecks++
        else zeroChecks = 0
        const noFrames = lastFrameAt > 0 && Date.now() - lastFrameAt > 60000
        if (zeroChecks < 4 && !noFrames) return
        restarting = true
        console.log('avatar-renderer: сессия мертва (w=0/нет кадров), перезапускаю')
        await stopRenderer()
        const again = await startRenderer()
        console.log('avatar-renderer: перезапуск', JSON.stringify(again))
        restarting = false
      } catch (_) {
        restarting = false
      }
    }, 5000)
    return { started, frames, videoSize, error }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
    await stopRenderer()
    return { started: false, frames, videoSize, error }
  }
}

async function stopRenderer() {
  started = false
  if (keepalive) { clearInterval(keepalive); keepalive = null }
  if (watchdog) { clearInterval(watchdog); watchdog = null }
  try { ws?.close() } catch (_) {}
  ws = null
  try { await cdp?.send('Page.stopScreencast') } catch (_) {}
  cdp = null
  try { await browser?.close() } catch (_) {}
  browser = null
  page = null
  latest = null
  frames = 0
  videoSize = { w: 0, h: 0 }
  return { started: false, frames, videoSize, error }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (url.pathname === '/start' && req.method === 'POST') {
    const status = await startRenderer()
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify(status))
  }
  if (url.pathname === '/stop' && req.method === 'POST') {
    const status = await stopRenderer()
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify(status))
  }
  if (url.pathname === '/status') {
    if (page) {
      const size = await page.evaluate(() => (window as unknown as { __size?: () => { w: number; h: number; err: string } }).__size?.() ?? { w: 0, h: 0, err: '' }).catch(() => null)
      if (size) videoSize = { w: size.w, h: size.h }
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ started, frames, videoSize, error, hasFrame: Boolean(latest) }))
  }
  if (url.pathname === '/frame.jpg') {
    if (!latest) {
      res.writeHead(204)
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'content-length': latest.length })
    return res.end(latest)
  }
  res.writeHead(404, { 'content-type': 'text/plain' })
  res.end('not found')
})

server.listen(PORT, '127.0.0.1', () => console.log(`avatar-renderer: http://127.0.0.1:${PORT}`))
process.on('SIGINT', async () => { await stopRenderer(); process.exit(0) })
process.on('SIGTERM', async () => { await stopRenderer(); process.exit(0) })

