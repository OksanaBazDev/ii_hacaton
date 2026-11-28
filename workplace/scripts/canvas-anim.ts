import { chromium } from 'playwright-core'
import { createHash } from 'node:crypto'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
const grab = async ()=> await page?.evaluate(()=>{const c=Array.from(document.querySelectorAll('canvas')).find(x=>x.width===768&&x.height===768);return c?c.toDataURL('image/png'):null})
const a = await grab(); await new Promise(r=>setTimeout(r,1500)); const b = await grab()
const h=(s:string)=>createHash('sha1').update(s).digest('hex').slice(0,8)
console.log('frames differ:', h(a||'') , h(b||''), h(a||'')!==h(b||''))
await page?.screenshot({ path: 'docs/e2e/dion-idle-anim.png', timeout: 60000 }).catch(()=>{})
console.log('shot')
await browser.close().catch(()=>{})
