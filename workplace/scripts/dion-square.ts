import { chromium } from 'playwright-core'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
if (!page) { console.log('no page'); process.exit(0) }
const code = page.locator('input[placeholder="******"]').first()
if (await code.count()) {
  await code.fill('166144')
  await page.waitForTimeout(500)
  await page.getByRole('button', { name: 'Войти' }).first().click({ timeout: 10000 }).catch(()=>{})
  await page.waitForTimeout(7000)
}
const cam = page.locator('#btn-camera-off')
if (await cam.count()) { await cam.click().catch(()=>{}) }
const mic = page.locator('#btn-microphone-off')
if (await mic.count()) { await mic.click().catch(()=>{}) }
await page.waitForTimeout(1500)
await page.evaluate(()=> (window as any).__mrAvatarEnsure?.())
await fetch('http://127.0.0.1:8770/api/speak',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'Иван, привет! Это аватар. Проверка кадра и звука.',interrupt:true})})
await page.waitForTimeout(2500)
console.log('diag', JSON.stringify(await page.evaluate(()=>({d:(window as any).__mrAvatarDiag?.(),dbg:(window as any).__mrAvatarDebug?.(),live:(window as any).__mrKtalkLive}))).slice(0,400))
await page.screenshot({ path: 'docs/e2e/dion-square-avatar.png', timeout: 60000 }).catch(()=>{})
console.log('shot')
await browser.close().catch(()=>{})
