import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
const data = await page?.evaluate(()=>{ const c=Array.from(document.querySelectorAll('canvas')).find(x=>x.width===1024&&x.height===576); return c? c.toDataURL('image/png'): null })
if (data) { writeFileSync('docs/e2e/canvas-live-now.png', Buffer.from(data.split(',')[1],'base64')); console.log('canvas bytes', data.length) }
await browser.close().catch(()=>{})
