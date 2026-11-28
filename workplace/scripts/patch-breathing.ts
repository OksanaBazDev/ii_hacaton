import { chromium } from 'playwright-core'
import { createHash } from 'node:crypto'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
await page?.evaluate(()=>{
  const w = window as any
  if (w.__mrAvatarFramePatched) return
  w.__mrAvatarFramePatched = true
  const orig = w.__mrAvatarFrame
  w.__mrAvatarFrame = async (b64: string) => {
    await orig(b64)
    const c = Array.from(document.querySelectorAll('canvas')).find((x:any)=>x.width===768&&x.height===768) as HTMLCanvasElement
    if (!c) return
    const tmp = document.createElement('canvas'); tmp.width=c.width; tmp.height=c.height
    tmp.getContext('2d')!.drawImage(c,0,0)
    const s = 1 + 0.006*Math.sin(Date.now()/700)
    const g = c.getContext('2d')!
    g.save(); g.translate(c.width/2,c.height/2); g.scale(s,s); g.drawImage(tmp,-c.width/2,-c.height/2); g.restore()
  }
})
const grab = async ()=> await page?.evaluate(()=>{const c=Array.from(document.querySelectorAll('canvas')).find(x=>x.width===768&&x.height===768);return c?c.toDataURL('image/png'):null})
const h=(s:string)=>createHash('sha1').update(s).digest('hex').slice(0,8)
const a=await grab(); await new Promise(r=>setTimeout(r,1200)); const b=await grab()
console.log('hashes', h(a||''), h(b||''), h(a||'')!==h(b||''))
await browser.close().catch(()=>{})
