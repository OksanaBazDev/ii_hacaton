import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc'))
if (!page) { console.log('no page'); process.exit(0) }
const name = page.locator('input').first()
if (await name.count()) { await name.fill('Аватар').catch(()=>{}); await page.waitForTimeout(400) }
await page.getByRole('button',{name:'Войти как гость'}).first().click({timeout:10000}).catch((e)=>console.log('guest err',e.message))
await page.waitForTimeout(2500)
const code = page.locator('input[placeholder="******"]').first()
if (await code.count()) { await code.fill('166144'); await page.waitForTimeout(400) }
await page.getByRole('button',{name:'Войти'}).first().click({timeout:10000}).catch((e)=>console.log('join err',e.message))
await page.waitForTimeout(8000)
for (const id of ['btn-camera-off','btn-microphone-off']) { const el=page.locator('#'+id); if(await el.count()) await el.click().catch(()=>{}) }
await page.waitForTimeout(1500)
await page.evaluate(()=> (window as any).__mrAvatarEnsure?.())
await fetch('http://127.0.0.1:8770/api/speak',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'Иван, привет! Это аватар. Проверка кадра 16 на 9.',interrupt:true})})
await page.waitForTimeout(3000)
const data = await page.evaluate(()=>{ const c=Array.from(document.querySelectorAll('canvas')).find((x:any)=>x.width===1024&&x.height===576); return c? c.toDataURL('image/png'):null })
if (data) writeFileSync('docs/e2e/canvas-169.png', Buffer.from(data.split(',')[1],'base64'))
console.log('diag', JSON.stringify(await page.evaluate(()=>({d:(window as any).__mrAvatarDiag?.(),live:(window as any).__mrKtalkLive}))).slice(0,300))
await browser.close().catch(()=>{})

