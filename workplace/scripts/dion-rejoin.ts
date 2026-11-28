import { chromium } from 'playwright-core'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc'))
if (!page) { console.log('no page'); process.exit(0) }
const bodyText = async () => (await page.locator('body').innerText()).replace(/\n/g,' | ').slice(0,160)
console.log('start:', await bodyText())
const name = page.locator('input').first()
if (await name.count()) { await name.fill('Аватар').catch(()=>{}); await page.waitForTimeout(400) }
const guest = page.getByRole('button',{name:'Войти как гость'}).first()
if (await guest.count()) { await guest.click({timeout:10000}).catch(()=>{}); await page.waitForTimeout(2500) }
const code = page.locator('input[placeholder="******"]').first()
if (await code.count()) { await code.fill('166144').catch(()=>{}); await page.waitForTimeout(600) }
const enter = page.getByRole('button',{name:'Войти'}).first()
if (await enter.count()) { await enter.click({timeout:10000}).catch(()=>{}) }
await page.waitForTimeout(9000)
console.log('after:', await bodyText())
for (const id of ['btn-camera-off','btn-microphone-off']) { const el=page.locator('#'+id); if(await el.count()) await el.click().catch(()=>{}) }
await page.waitForTimeout(1500)
await page.evaluate(()=> (window as any).__mrAvatarEnsure?.())
await fetch('http://127.0.0.1:8770/api/speak',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'Иван, привет! Я снова в комнате. Проверка связи и кадра.',interrupt:true})})
await page.waitForTimeout(2500)
console.log('diag', JSON.stringify(await page.evaluate(()=>({d:(window as any).__mrAvatarDiag?.(),live:(window as any).__mrKtalkLive}))).slice(0,260))
await browser.close().catch(()=>{})
