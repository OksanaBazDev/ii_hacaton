import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `(()=>({camOff:!!document.getElementById('btn-camera-off'),camOn:!!document.getElementById('btn-camera-on'),micOff:!!document.getElementById('btn-microphone-off'),micOn:!!document.getElementById('btn-microphone-on'), testids:[...document.querySelectorAll('[data-testid]')].map(e=>e.getAttribute('data-testid')).filter(x=>/mic|cam/i.test(x||''))}))()`, returnByValue: true }, sid)
console.log(JSON.stringify(r.result.value))
cap.close()
