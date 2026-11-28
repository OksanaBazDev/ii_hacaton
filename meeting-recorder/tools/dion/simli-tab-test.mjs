import { readFileSync } from 'node:fs'
import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sdk = readFileSync('clients/ktalk-extension/simli-client.js','utf8')
const { targetId } = await cap.send('Target.createTarget', { url: 'about:blank' })
const { sessionId } = await cap.send('Target.attachToTarget', { targetId, flatten: true })
await cap.send('Runtime.evaluate', { expression: sdk }, sessionId, 30000)
const token = await (await fetch('http://127.0.0.1:8770/api/simli/session',{method:'POST'})).json()
const expr = `(async()=>{const v=document.createElement('video');v.autoplay=true;v.muted=true;v.style.cssText='position:fixed;width:320px;height:180px;opacity:0.01';const a=document.createElement('audio');a.autoplay=true;document.body.append(v,a);const c=new SimliBundle.SimliClient(${JSON.stringify(token.session_token)},v,a,null,SimliBundle.LogLevel.WARN);let err='';c.on('error',e=>err=String(e));try{await Promise.race([c.start(),new Promise((_,r)=>setTimeout(()=>r(new Error('timeout')),25000))]);await new Promise(r=>setTimeout(r,2000));return JSON.stringify({ok:true,w:v.videoWidth,h:v.videoHeight,err})}catch(e){return JSON.stringify({ok:false,error:e.message,err})}})()`
const r = await cap.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId, 40000)
console.log('result:', r.result && r.result.value)
await cap.send('Target.closeTarget', { targetId }).catch(()=>{})
cap.close()
