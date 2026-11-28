import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
const res = await page?.evaluate(()=>{
  const c=Array.from(document.querySelectorAll('canvas')).find(x=>x.width===1024&&x.height===576) as HTMLCanvasElement
  const vids=Array.from(document.querySelectorAll('video')).map(v=>({w:v.videoWidth,h:v.videoHeight,live:!!v.srcObject, tracks: v.srcObject? (v.srcObject as MediaStream).getTracks().map(t=>t.kind+':'+t.label+':'+t.enabled):[]}))
  return {data:c?c.toDataURL('image/png'):null, diag:(window as any).__mrAvatarDiag?.(), vids}
})
if (res?.data) writeFileSync('docs/e2e/canvas-final.png', Buffer.from(res.data.split(',')[1],'base64'))
console.log('diag', JSON.stringify(res?.diag)); console.log('videos', JSON.stringify(res?.vids).slice(0,500))
await browser.close().catch(()=>{})
