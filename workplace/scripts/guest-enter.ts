import { chromium } from 'playwright-core'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
if (!page) { console.log('no page'); process.exit(0) }
const input = page.locator('input[placeholder="******"]').first()
if (await input.count()) {
  await input.click()
  await input.fill('166144')
  await page.waitForTimeout(800)
  const btn = page.getByRole('button', { name: 'Войти' }).first()
  console.log('disabled before:', await btn.isDisabled())
  await btn.click({ timeout: 10000 }).catch((e:any)=>console.log('click err', e.message))
  await page.waitForTimeout(6000)
  console.log('url:', page.url())
  console.log('text:', (await page.locator('body').innerText()).slice(0,200))
} else console.log('no code input')
await browser.close().catch(()=>{})
