import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
const res = await page?.evaluate(()=>{
  const c=Array.from(document.querySelectorAll('canvas')).find(x=>x.width===1024&&x.height===576)
  if(!c) return null
  const g=c.getContext('2d'); g.fillStyle='red'; g.fillRect(0,0,200,200)
  return {data:c.toDataURL('image/png'), diag:(window as any).__mrAvatarDiag?.(), debug:(window as any).__mrAvatarDebug?.()}
})
if (res) { writeFileSync('docs/e2e/canvas-red.png', Buffer.from(res.data.split(',')[1],'base64')); console.log('diag', JSON.stringify(res.diag), 'debug', JSON.stringify(res.debug)) }
await browser.close().catch(()=>{})
