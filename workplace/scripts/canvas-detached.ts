import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'
const frame = Buffer.from(await (await fetch('http://127.0.0.1:8780/frame.jpg')).arrayBuffer()).toString('base64')
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('dion.vc/event'))
await page?.evaluate(async (b64)=>{ const c=document.createElement('canvas'); c.width=1024;c.height=576; (window as any).__tc=c; const bin=atob(b64); const u=new Uint8Array(bin.length); for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i); const bmp=await createImageBitmap(new Blob([u],{type:'image/jpeg'})); c.getContext('2d')!.drawImage(bmp,0,0,c.width,c.height) }, frame)
await new Promise(r=>setTimeout(r,1500))
const data = await page?.evaluate(()=>{ const c=(window as any).__tc as HTMLCanvasElement; return c? c.toDataURL('image/png'):null })
if (data) { writeFileSync('docs/e2e/canvas-detached.png', Buffer.from(data.split(',')[1],'base64')); console.log('saved', data.length) }
await browser.close().catch(()=>{})
