import { chromium } from 'playwright-core'
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p=>p.url().includes('8770/stream'))
console.log('page:', page && page.url())
const logs: string[] = []
page?.on('console', m=>{ logs.push(m.text()) })
await page?.evaluate(()=>{ const v=document.querySelector('#simli'); return {w:v?.videoWidth, src:v?.srcObject? 'obj':'none'} })
await fetch('http://127.0.0.1:8770/api/speak',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'Проверка липсинка аватара.',interrupt:true})})
await new Promise(r=>setTimeout(r,6000))
console.log('logs tail:')
for (const l of logs.slice(-12)) console.log(l.slice(0,200))
const st = await page?.evaluate(()=>{ const v=document.querySelector('#simli') as HTMLVideoElement; return {w:v?.videoWidth,h:v?.videoHeight,ready:v?.readyState, hasStream: !!v?.srcObject} })
console.log('state:', JSON.stringify(st))
await browser.close().catch(()=>{})
