import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `JSON.stringify(window.__mrKtalkLive||null)`, returnByValue: true }, sid)
console.log('live:', (r.result.value||'').slice(0,800))
const s = await cap.send('Runtime.evaluate', { expression: `JSON.stringify({camOn:!!document.getElementById('btn-camera-on'),micOn:!!document.getElementById('btn-microphone-on')})`, returnByValue: true }, sid)
console.log('ui:', s.result.value)
cap.close()
