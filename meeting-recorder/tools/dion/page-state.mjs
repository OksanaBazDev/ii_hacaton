import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `(()=>{const b=[...document.querySelectorAll('button')].filter(x=>x.offsetParent!==null).map(x=>({t:(x.innerText||'').trim().slice(0,40),dis:x.disabled}));return {text:(document.body.innerText||'').slice(0,400),buttons:b.filter(x=>x.t)}})()`, returnByValue: true }, sid)
console.log(JSON.stringify(r.result.value).slice(0,900))
cap.close()
