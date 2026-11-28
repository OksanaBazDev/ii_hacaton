import { writeFileSync } from 'node:fs'
import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `JSON.stringify({diag:window.__mrAvatarDiag(),debug:window.__mrAvatarDebug(),videos:document.querySelectorAll('video').length})`, returnByValue: true }, sid)
console.log('state:', (r.result.value||'').slice(0,500))
const shot = await cap.send('Page.captureScreenshot', { format: 'png' }, sid, 20000)
writeFileSync('C:/Users/IKotelnikov/Desktop/Projects/my-agentic-workspace/workplace/docs/e2e/dion-avatar-live2.png', Buffer.from(shot.data,'base64'))
console.log('shot saved')
cap.close()
