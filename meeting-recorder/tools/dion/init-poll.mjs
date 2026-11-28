import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: (...a)=>console.log(...a) })
const sid = await cap.waitPageSession()
const s = await (await fetch('http://127.0.0.1:8770/api/simli/session',{method:'POST'})).json()
console.log('token', s.ok, s.reason||'')
await cap.send('Runtime.evaluate', { expression: `window.__mrAvatarInit(${JSON.stringify(s.session_token)}); 'started'`, returnByValue: true }, sid)
for (let i=0;i<12;i++) {
  await new Promise(r=>setTimeout(r,2500))
  const d = await cap.send('Runtime.evaluate', { expression: `JSON.stringify({diag:window.__mrAvatarDiag(),debug:window.__mrAvatarDebug?window.__mrAvatarDebug():null})`, returnByValue: true }, sid)
  console.log(i, (d.result.value||'').slice(0,400))
}
cap.close()
