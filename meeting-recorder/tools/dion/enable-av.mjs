import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `(()=>{const c=document.getElementById('btn-camera-off'); if(c){c.click();} const m=document.getElementById('btn-microphone-off'); if(m){m.click();} return {cam:!!c,mic:!!m}})()`, returnByValue: true }, sid)
console.log('clicked:', JSON.stringify(r.result.value))
await new Promise(r=>setTimeout(r,2500))
const s = await cap.send('Runtime.evaluate', { expression: `(()=>({camOn:!!document.getElementById('btn-camera-on'),micOn:!!document.getElementById('btn-microphone-on'),diag:window.__mrAvatarDiag&&window.__mrAvatarDiag(),debug:window.__mrAvatarDebug&&window.__mrAvatarDebug()}))()`, returnByValue: true }, sid)
console.log('state:', JSON.stringify(s.result.value).slice(0,400))
cap.close()
