import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `(()=>{const inputs=[...document.querySelectorAll('input')].map(i=>({ph:i.placeholder,val:i.value,type:i.type}));const btns=[...document.querySelectorAll('button')].filter(b=>/войти/i.test(b.innerText||'')).map(b=>({t:b.innerText.trim(),dis:b.disabled}));return {inputs,btns,text:(document.body.innerText||'').slice(-300),code:window.__MR_GUEST_CODE||null}})()`, returnByValue: true }, sid)
console.log(JSON.stringify(r.result.value))
cap.close()
