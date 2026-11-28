import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'
const frame = Buffer.from(await (await fetch('http://127.0.0.1:8780/frame.jpg')).arrayBuffer()).toString('base64')
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
const res = await page?.evaluate(async (b64)=>{
  const bin=atob(b64); const u=new Uint8Array(bin.length); for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i)
  const c=Array.from(document.querySelectorAll('canvas')).find(x=>x.width===1024&&x.height===576) as HTMLCanvasElement
  const g=c.getContext('2d')!; g.drawImage(await createImageBitmap(new Blob([u],{type:'image/jpeg'})),0,0,c.width,c.height)
  const px=g.getImageData(512,288,1,1).data
  return {px:[px[0],px[1],px[2]], data:c.toDataURL('image/png')}
}, frame)
if (res) { writeFileSync('docs/e2e/canvas-manual2.png', Buffer.from(res.data.split(',')[1],'base64')); console.log('px', res.px) }
await browser.close().catch(()=>{})
