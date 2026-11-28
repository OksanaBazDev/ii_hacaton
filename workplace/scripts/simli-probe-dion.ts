// Проверка Simli в конкретном Chrome (CDP): isolated page, без хуков Dion.
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'

const sdk = readFileSync('C:\\Users\\IKotelnikov\\Desktop\\Projects\\meeting-recorder\\clients\\ktalk-extension\\simli-client.js', 'utf8')
const tokenRes = await fetch('http://127.0.0.1:8770/api/simli/session', { method: 'POST' })
const token = (await tokenRes.json()) as { ok: boolean; session_token?: string; reason?: string }
console.log('token:', token.ok ? 'ok' : token.reason)

const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const context = browser.contexts()[0] ?? (await browser.newContext())
const page = await context.newPage()
page.on('console', (m) => { if (/simli|probe/i.test(m.text())) console.log('console:', m.text().slice(0, 200)) })
await page.goto('https://dion.vc/', { waitUntil: 'domcontentloaded' })
await page.addScriptTag({ content: sdk })
const result = await page.evaluate(async (t) => {
  const w = window as unknown as { SimliBundle: { SimliClient: new (a: string, v: HTMLVideoElement, au: HTMLAudioElement, c: unknown, l: unknown) => { start: () => Promise<void>; on: (e: string, f: (x: unknown) => void) => void }; LogLevel: { WARN: unknown } } }
  const video = document.createElement('video')
  video.autoplay = true
  video.muted = true
  video.style.cssText = 'position:fixed;width:320px;height:180px;opacity:0.01'
  const audio = document.createElement('audio')
  audio.autoplay = true
  document.body.append(video, audio)
  const client = new w.SimliBundle.SimliClient(t, video, audio, null, w.SimliBundle.LogLevel.WARN)
  let err = ''
  client.on('error', (e) => { err = String(e) })
  try {
    await Promise.race([
      client.start(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('start timeout 25s')), 25000)),
    ])
    await new Promise((r) => setTimeout(r, 1500))
    return { ok: true, w: video.videoWidth, h: video.videoHeight, err }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), err }
  }
}, token.session_token!)
console.log(JSON.stringify(result))
await page.close()
await browser.close().catch(() => {})
