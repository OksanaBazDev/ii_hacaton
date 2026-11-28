import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
await cap.send('Page.navigate', { url: 'https://dion.vc/event/ivan-kotelnikov?showWeb=true' }, sid)
await new Promise(r=>setTimeout(r,8000))
const r = await cap.send('Runtime.evaluate', { expression: `(()=>({url:location.href,text:(document.body.innerText||'').slice(0,400)}))()`, returnByValue: true }, sid)
console.log(JSON.stringify(r.result.value))
cap.close()
