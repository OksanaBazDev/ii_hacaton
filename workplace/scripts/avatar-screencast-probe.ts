import { chromium } from 'playwright-core'

const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const context = browser.contexts()[0] ?? (await browser.newContext())
const page = await context.newPage()
page.on('console', (m) => { if (/simli|mr-avatar|error/i.test(m.text())) console.log('console:', m.text().slice(0, 160)) })
await page.goto('http://127.0.0.1:8770/stream?clean=1', { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(12000)
const state = await page.evaluate(() => {
  const v = document.querySelector('#simli') as HTMLVideoElement | null
  return { w: v?.videoWidth, h: v?.videoHeight, ready: v?.readyState, paused: v?.paused }
})
console.log('video:', JSON.stringify(state))

const session = await context.newCDPSession(page)
let frames = 0
let lastSize = 0
session.on('Page.screencastFrame', async (e: { data: string; sessionId: number }) => {
  frames++
  lastSize = e.data.length
  await session.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {})
})
await session.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 1024, maxHeight: 576 })
await page.bringToFront()
await page.waitForTimeout(6000)
await session.send('Page.stopScreencast')
console.log('frames:', frames, 'lastBytes:', lastSize)
await page.close()
await browser.close().catch(() => {})
