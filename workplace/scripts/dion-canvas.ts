import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
const data = await page?.evaluate(()=>{ const c=document.querySelector('canvas'); return c? c.toDataURL('image/png'): null })
if (data) { writeFileSync('docs/e2e/dion-camera-canvas.png', Buffer.from(data.split(',')[1],'base64')); console.log('canvas saved', data.length) } else console.log('no canvas')
await browser.close().catch(()=>{})
