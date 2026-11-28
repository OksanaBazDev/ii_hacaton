import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
const sdk = readFileSync('C:\\Users\\IKotelnikov\\Desktop\\Projects\\meeting-recorder\\clients\\ktalk-extension\\simli-client.js','utf8')
const token = await (await fetch('http://127.0.0.1:8770/api/simli/session',{method:'POST'})).json()
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333')
const ctx = browser.contexts()[0]
const page = await ctx.newPage()
await page.goto('about:blank')
await page.evaluate(sdk)
const res = await page.evaluate(async (t) => {
  const w = window as any
  const v=document.createElement('video'); v.autoplay=true; v.muted=true; v.style.cssText='position:fixed;width:320px;height:180px;opacity:0.01'
  const a=document.createElement('audio'); a.autoplay=true
  document.body.append(v,a)
  const c=new w.SimliBundle.SimliClient(t,v,a,null,w.SimliBundle.LogLevel.WARN)
  let err=''; c.on('error',(e:any)=>{err=String(e)})
  try{ await Promise.race([c.start(), new Promise((_,rej)=>setTimeout(()=>rej(new Error('timeout 25s')),25000))]); await new Promise(r=>setTimeout(r,1500)); return {ok:true,w:v.videoWidth,h:v.videoHeight,err} }catch(e:any){ return {ok:false,error:e.message,err} }
}, token.session_token)
console.log(JSON.stringify(res))
await page.close(); await browser.close().catch(()=>{})
