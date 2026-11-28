import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const { targetInfos } = await cap.send('Target.getTargets')
const av = targetInfos.find(t=>t.url.includes('8770/stream'))
console.log('avatar target:', av && av.url, av && av.targetId.slice(0,8))
if (av) {
  const { sessionId } = await cap.send('Target.attachToTarget', { targetId: av.targetId, flatten: true })
  const r = await cap.send('Runtime.evaluate', { expression: `(()=>{const v=document.querySelector('#simli');return JSON.stringify({badge:document.getElementById('badge')?.textContent, video:{w:v?.videoWidth,h:v?.videoHeight,ready:v?.readyState,display:v?.style.display}, face:document.getElementById('face')?.style.display})})()`, returnByValue: true }, sessionId)
  console.log(r.result.value)
}
cap.close()
