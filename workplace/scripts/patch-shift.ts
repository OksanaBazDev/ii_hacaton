import { chromium } from 'playwright-core'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
await page?.evaluate(()=>{
  const w = window as any
  if (w.__mrAvatarShifted) return
  w.__mrAvatarShifted = true
  const orig = w.__mrAvatarFrame
  w.__mrAvatarFrame = async (b64: string) => {
    await orig(b64)
    const c = Array.from(document.querySelectorAll('canvas')).find((x:any)=>x.width===768&&x.height===768) as HTMLCanvasElement
    if (!c) return
    const tmp = document.createElement('canvas'); tmp.width=c.width; tmp.height=c.height
    tmp.getContext('2d')!.drawImage(c,0,0)
    const g = c.getContext('2d')!
    g.fillStyle='#0b0d10'; g.fillRect(0,0,c.width,c.height)
    const shift = Math.round(c.width*0.09)
    g.drawImage(tmp, shift, 0)
  }
})
console.log('shift applied')
await browser.close().catch(()=>{})
