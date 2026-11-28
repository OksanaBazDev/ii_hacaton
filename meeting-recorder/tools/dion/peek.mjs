import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: (...a)=>console.log(...a) })
await cap.waitPageSession()
const info = await cap.evalOnPage(`(()=>({url:location.href,title:document.title,text:(document.body.innerText||'').slice(0,300)}))()`)
console.log(JSON.stringify(info))
cap.close()

