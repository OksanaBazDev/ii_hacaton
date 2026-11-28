import { chromium } from 'playwright-core'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const profile = process.env.PROFILE || mkdtempSync(join(tmpdir(), 'simli-prof-'))
const context = await chromium.launchPersistentContext(profile, {
  executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  headless: true,
  args: [
    '--remote-debugging-port=9444',
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    '--disable-features=BlockInsecurePrivateNetworkRequests,ContentSecurityPolicy',
    '--disable-web-security',
    '--disable-extensions',
  ],
})
const page = await context.newPage()
page.on('console', (m) => { if (/simli|FAILED|error/i.test(m.text())) console.log('console:', m.text().slice(0, 140)) })
await page.goto('http://127.0.0.1:8770/stream?clean=1', { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(12000)
const state = await page.evaluate(() => {
  const v = document.querySelector('#simli') as HTMLVideoElement | null
  return { w: v?.videoWidth, h: v?.videoHeight, ready: v?.readyState }
})
console.log('profile:', profile, 'video:', JSON.stringify(state))
await context.close()

