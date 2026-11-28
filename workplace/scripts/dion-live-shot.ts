import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
if (page) {
  const st = await page.evaluate(()=>({diag:(window as any).__mrAvatarDiag?.(),debug:(window as any).__mrAvatarDebug?.()}))
  console.log('state', JSON.stringify(st).slice(0,250))
  await page.screenshot({ path: 'docs/e2e/dion-live-with-user.png', timeout: 60000 }).catch((e:any)=>console.log('shot err', e.message))
  console.log('shot done')
}
await browser.close().catch(()=>{})
