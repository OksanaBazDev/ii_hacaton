import { chromium } from 'playwright-core'
import { createHash } from 'node:crypto'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
await page?.evaluate(()=>{
  const w = window as any
  const cv = () => Array.from(document.querySelectorAll('canvas')).find((x:any)=>x.width===768&&x.height===768) as HTMLCanvasElement
  let bmp: ImageBitmap | null = null
  const draw = () => {
    const c = cv(); if (!c || !bmp) return
    const g = c.getContext('2d')!
    const t = Date.now()
    const s = 1.20 * (1 + 0.012*Math.sin(t/650))
    const dy = Math.sin(t/900) * 4
    g.fillStyle='#0b0d10'; g.fillRect(0,0,c.width,c.height)
    g.save(); g.translate(c.width/2 + c.width*0.07, c.height/2 + dy); g.scale(s,s)
    g.drawImage(bmp, -c.width/2, -c.height/2, c.width, c.height); g.restore()
  }
  w.__mrAvatarFrame = async (b64: string) => {
    const bin = atob(b64); const u = new Uint8Array(bin.length)
    for (let i=0;i<bin.length;i++) u[i]=bin.charCodeAt(i)
    const next = await createImageBitmap(new Blob([u],{type:'image/jpeg'}))
    bmp?.close?.(); bmp = next; draw()
  }
  if (!w.__mrBreathTimer) {
    w.__mrBreathTimer = setInterval(draw, 80)
  }
})
const grab = async ()=> await page?.evaluate(()=>{const c=Array.from(document.querySelectorAll('canvas')).find(x=>x.width===768&&x.height===768);return c?c.toDataURL('image/png'):null})
const h=(s:string)=>createHash('sha1').update(s).digest('hex').slice(0,8)
const a=await grab(); await new Promise(r=>setTimeout(r,900)); const b=await grab(); await new Promise(r=>setTimeout(r,900)); const c=await grab()
console.log('hashes', h(a||''), h(b||''), h(c||''), 'differ', h(a||'')!==h(b||'') && h(b||'')!==h(c||''))
await browser.close().catch(()=>{})
