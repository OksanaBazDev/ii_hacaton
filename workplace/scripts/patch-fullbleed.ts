import { chromium } from 'playwright-core'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
await page?.evaluate(()=>{
  const w = window as any
  w.__mrAvatarFrame = async (b64: string) => {
    const c = Array.from(document.querySelectorAll('canvas')).find((x:any)=>x.width===768&&x.height===768) as HTMLCanvasElement
    if (!c) return
    const bin = atob(b64); const u = new Uint8Array(bin.length)
    for (let i=0;i<bin.length;i++) u[i]=bin.charCodeAt(i)
    const bmp = await createImageBitmap(new Blob([u],{type:'image/jpeg'}))
    const g = c.getContext('2d')!
    g.fillStyle='#0b0d10'; g.fillRect(0,0,c.width,c.height)
    const s = 1.18 * (1 + 0.004*Math.sin(Date.now()/700))
    g.save()
    g.translate(c.width/2 + c.width*0.07, c.height/2)
    g.scale(s,s)
    g.drawImage(bmp, -c.width/2, -c.height/2, c.width, c.height)
    g.restore()
    bmp.close && bmp.close()
  }
})
console.log('patched full-bleed shift')
await browser.close().catch(()=>{})
