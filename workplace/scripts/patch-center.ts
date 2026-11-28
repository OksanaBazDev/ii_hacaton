import { chromium } from 'playwright-core'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc'))
await page?.evaluate(()=>{
  const w = window as any
  const cv = () => Array.from(document.querySelectorAll('canvas')).find((x:any)=>x.width===1024&&x.height===576) as HTMLCanvasElement
  let bmp: ImageBitmap | null = null
  const draw = () => {
    const c = cv(); if (!c || !bmp) return
    const g = c.getContext('2d')!
    const t = Date.now()
    const s = 1.24 * (1 + 0.004*Math.sin(t/700))
    g.fillStyle='#0b0d10'; g.fillRect(0,0,c.width,c.height)
    g.save(); g.translate(c.width/2 + c.width*0.11, c.height/2); g.scale(s,s)
    g.drawImage(bmp, -c.width/2, -c.height/2, c.width, c.height); g.restore()
  }
  w.__mrAvatarFrame = async (b64: string) => {
    const bin = atob(b64); const u = new Uint8Array(bin.length)
    for (let i=0;i<bin.length;i++) u[i]=bin.charCodeAt(i)
    const next = await createImageBitmap(new Blob([u],{type:'image/jpeg'}))
    bmp?.close?.(); bmp = next; draw()
  }
  if (!w.__mrBreathTimer) w.__mrBreathTimer = setInterval(draw, 80)
})
await fetch('http://127.0.0.1:8770/api/speak',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'Проверка центрирования. Аватар должен быть по центру.',interrupt:true})})
console.log('centered live')
await browser.close().catch(()=>{})
