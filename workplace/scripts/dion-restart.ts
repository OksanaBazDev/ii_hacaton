import { chromium } from 'playwright-core'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
await page.getByRole('button',{name:'Войти'}).first().click({timeout:10000}).catch((e)=>console.log('join err',e.message))
await page.waitForTimeout(7000)
for (const id of ['btn-camera-off','btn-microphone-off']) { const el=page.locator('#'+id); if(await el.count()) await el.click().catch(()=>{}) }
await page.waitForTimeout(1500)
await page.evaluate(()=> (window as any).__mrAvatarEnsure?.())
await fetch('http://127.0.0.1:8770/api/speak',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'Иван, привет! Я снова в комнате. Камера и микрофон включены, проверка связи.',interrupt:true})})
await page.waitForTimeout(2500)
console.log('diag', JSON.stringify(await page.evaluate(()=>({d:(window as any).__mrAvatarDiag?.(),live:(window as any).__mrKtalkLive}))).slice(0,300))
await page.screenshot({path:'docs/e2e/dion-restart.png',timeout:60000}).catch(()=>{})
console.log('shot')
await browser.close().catch(()=>{})
