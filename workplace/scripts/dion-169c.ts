import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc'))
for (const id of ['btn-camera-off','btn-microphone-off']) { const el=page.locator('#'+id); if(await el.count()) await el.click().catch(()=>{}) }
await page.waitForTimeout(1500)
await page.evaluate(()=> (window as any).__mrAvatarEnsure?.())
await fetch('http://127.0.0.1:8770/api/speak',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'Иван, привет! Это аватар. Кадр 16 на 9, проверка.',interrupt:true})})
await page.waitForTimeout(3000)
const data = await page.evaluate(()=>{ const c=Array.from(document.querySelectorAll('canvas')).find((x:any)=>x.width===1024&&x.height===576); return c? c.toDataURL('image/png'):null })
if (data) writeFileSync('docs/e2e/canvas-169-final.png', Buffer.from(data.split(',')[1],'base64'))
console.log('frames', JSON.stringify(await page.evaluate(()=>(window as any).__mrAvatarDiag?.())))
await browser.close().catch(()=>{})
