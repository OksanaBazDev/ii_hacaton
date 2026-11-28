import { chromium } from 'playwright-core'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
const btn = page.getByRole('button', { name: 'Войти' }).first()
await btn.click({ timeout: 10000 }).catch((e)=>console.log('click err', e.message))
await page.waitForTimeout(8000)
console.log('url', page.url())
console.log('diag', JSON.stringify(await page.evaluate(()=>({d:(window as any).__mrAvatarDiag?.(),live:(window as any).__mrKtalkLive}))).slice(0,300))
await browser.close().catch(()=>{})
