import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const proto = await cap.send('Runtime.evaluate', { expression: 'RTCPeerConnection.prototype' }, sid)
const objs = await cap.send('Runtime.queryObjects', { prototypeObjectId: proto.result.objectId }, sid)
const stats = await cap.send('Runtime.callFunctionOn', {
  objectId: objs.objects.objectId,
  functionDeclaration: `function(){return Promise.all(Array.from(this).map(async pc=>{const s=await pc.getStats();return Array.from(s.values()).filter(x=>x.type==='outbound-rtp').map(x=>({kind:x.kind,bytes:x.bytesSent||0,frames:x.framesEncoded||0}))}))}`,
  awaitPromise: true, returnByValue: true,
}, sid, 20000)
console.log('outbound:', JSON.stringify(stats.result.value))
cap.close()
