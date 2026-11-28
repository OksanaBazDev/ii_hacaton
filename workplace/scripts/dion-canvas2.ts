import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
const list = await page?.evaluate(()=>Array.from(document.querySelectorAll('canvas')).map((c,i)=>({i,w:c.width,h:c.height,id:c.id,cls:c.className,style:c.getAttribute('style')?.slice(0,60)})))
console.log(JSON.stringify(list))
const data = await page?.evaluate(()=>{ const c=Array.from(document.querySelectorAll('canvas')).find(x=>x.width===1024&&x.height===576); return c? c.toDataURL('image/png'): null })
if (data) { writeFileSync('docs/e2e/dion-camera-canvas2.png', Buffer.from(data.split(',')[1],'base64')); console.log('saved', data.length) }
await browser.close().catch(()=>{})
