import { chromium } from 'playwright-core'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
console.log('page:', !!page)
if (page) {
  const st = await page.evaluate(()=>({diag:(window as any).__mrAvatarDiag?.(),debug:(window as any).__mrAvatarDebug?.()}))
  console.log('state:', JSON.stringify(st).slice(0,300))
  await page.bringToFront().catch(()=>{})
  await page.screenshot({ path: 'docs/e2e/dion-avatar-simli.png', timeout: 60000 })
  console.log('shot saved')
}
await browser.close().catch(()=>{})
