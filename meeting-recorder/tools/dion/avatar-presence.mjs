import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `(()=>({avatar:typeof window.__mrAvatarInit, diag: (window.__mrAvatarDiag&&window.__mrAvatarDiag())||null, dion:!!window.__mrDionInjected}))()`, returnByValue: true }, sid)
console.log(JSON.stringify(r.result.value))
cap.close()
