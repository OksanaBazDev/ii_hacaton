import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `(()=>({simli:typeof window.__Simli, keys: window.__Simli?Object.keys(window.__Simli):null, err: window.__mrAvatarErr||null}))()`, returnByValue: true }, sid)
console.log(JSON.stringify(r.result.value))
cap.close()
