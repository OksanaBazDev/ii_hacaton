import { chromium } from 'playwright-core'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const context = browser.contexts()[0]
for (const p of context.pages()) console.log('page:', p.url().slice(0,80))
const page = context.pages().find(p=>p.url().includes('dion.vc/event'))
if (page) {
  const state = await page.evaluate(()=>({diag:(window as any).__mrAvatarDiag?.(), debug:(window as any).__mrAvatarDebug?.(), videos:document.querySelectorAll('video').length}))
  console.log('state:', JSON.stringify(state).slice(0,500))
  await page.screenshot({ path: 'docs/e2e/dion-avatar-live2.png' })
  console.log('shot saved')
}
await browser.close().catch(()=>{})
