import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `(()=>({url:location.href,avatar:typeof window.__mrAvatarInit,dion:!!window.__mrDionInjected,diag:(window.__mrAvatarDiag&&window.__mrAvatarDiag())||null,text:(document.body.innerText||'').slice(0,160)}))()`, returnByValue: true }, sid)
console.log(JSON.stringify(r.result.value))
cap.close()
