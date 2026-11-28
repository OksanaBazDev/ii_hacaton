import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `(async()=>{const d=JSON.parse(await (async()=>JSON.stringify({diag:window.__mrAvatarDiag(),debug:window.__mrAvatarDebug()}))());const pcs=window.__mrPcs||[];return JSON.stringify(d)})()`, awaitPromise: true, returnByValue: true }, sid)
console.log('state:', (r.result&&r.result.value||'').slice(0,400))
const shot = await cap.send('Page.captureScreenshot', { format: 'png' }, sid)
import { writeFileSync } from 'node:fs'
writeFileSync('C:/Users/IKotelnikov/Desktop/Projects/my-agentic-workspace/workplace/docs/e2e/dion-avatar-live.png', Buffer.from(shot.data,'base64'))
console.log('screenshot saved')
cap.close()
