import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `(()=>{const b=[...document.querySelectorAll('button')].find(x=>/^войти$/i.test((x.innerText||'').trim()));if(b){b.click();return 'clicked'}return 'none'})()`, returnByValue: true }, sid)
console.log('join:', r.result.value)
await new Promise(r=>setTimeout(r,6000))
const s = await cap.send('Runtime.evaluate', { expression: `JSON.stringify({url:location.href,pcs:(window.__mrAvatarDiag&&window.__mrAvatarDiag())||null,live:window.__mrKtalkLive||null})`, returnByValue: true }, sid)
console.log(s.result.value)
cap.close()
