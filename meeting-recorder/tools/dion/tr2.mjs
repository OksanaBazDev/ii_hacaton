import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const proto = await cap.send('Runtime.evaluate', { expression: 'RTCPeerConnection.prototype' }, sid)
const objs = await cap.send('Runtime.queryObjects', { prototypeObjectId: proto.result.objectId }, sid)
const r = await cap.send('Runtime.callFunctionOn', {
  objectId: objs.objects.objectId,
  functionDeclaration: `function(){return Array.from(this).map(pc=>({state:pc.connectionState,tr:pc.getTransceivers().map(t=>[t.mid,t.direction,t.currentDirection,t.sender.track?t.sender.track.kind:'-',t.receiver.track?t.receiver.track.kind:'-']) }))}`,
  returnByValue: true,
}, sid)
console.log(JSON.stringify(r.result.value))
cap.close()
