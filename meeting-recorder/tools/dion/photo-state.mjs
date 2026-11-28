import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
import { writeFileSync } from 'node:fs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const proto = await cap.send('Runtime.evaluate', { expression: 'RTCPeerConnection.prototype' }, sid)
const objs = await cap.send('Runtime.queryObjects', { prototypeObjectId: proto.result.objectId }, sid)
const stats = await cap.send('Runtime.callFunctionOn', {
  objectId: objs.objects.objectId,
  functionDeclaration: `function(){return Promise.all(Array.from(this).map(async pc=>{const s=await pc.getStats();return Array.from(s.values()).filter(x=>x.type==='outbound-rtp').map(x=>({kind:x.kind,bytes:x.bytesSent||0,frames:x.framesEncoded||0}))}))}`,
  awaitPromise: true, returnByValue: true,
}, sid)
console.log('stats:', JSON.stringify(stats.result.value))
const d = await cap.send('Runtime.evaluate', { expression: 'JSON.stringify({diag:window.__mrAvatarDiag(),debug:window.__mrAvatarDebug()})', returnByValue: true }, sid)
console.log('avatar:', d.result.value)
const shot = await cap.send('Page.captureScreenshot', { format: 'png' }, sid, 30000)
writeFileSync('C:/Users/IKotelnikov/Desktop/Projects/my-agentic-workspace/workplace/docs/e2e/dion-avatar-photo.png', Buffer.from(shot.data,'base64'))
console.log('shot saved')
cap.close()
