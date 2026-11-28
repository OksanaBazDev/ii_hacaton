import { chromium } from 'playwright-core'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc'))
const code = page.locator('input[placeholder="******"]').first()
await code.fill('166144').catch((e)=>console.log('fill err',e.message))
await page.waitForTimeout(500)
const btn = page.getByRole('button',{name:'Войти'}).first()
console.log('disabled:', await btn.isDisabled().catch(()=>null))
await btn.click({timeout:10000}).catch((e)=>console.log('click err',e.message))
await page.waitForTimeout(8000)
console.log('text:', (await page.locator('body').innerText()).slice(0,160).replace(/\n/g,' | '))
console.log('diag:', JSON.stringify(await page.evaluate(()=>({d:(window as any).__mrAvatarDiag?.(),live:(window as any).__mrKtalkLive}))).slice(0,220))
await browser.close().catch(()=>{})
