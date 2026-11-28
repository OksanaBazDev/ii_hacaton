import { chromium } from 'playwright-core'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
if (page) { await page.screenshot({ path: 'docs/e2e/dion-live-avatar-final.png', timeout: 60000 }).catch(()=>{}); console.log('shot') }
await browser.close().catch(()=>{})
