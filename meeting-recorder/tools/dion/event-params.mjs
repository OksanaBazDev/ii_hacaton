import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const expr = `(async()=>{const r=await fetch('https://api.dion.vc/conference/v2/events/slug/ivan-kotelnikov',{credentials:'include'});return await r.json()})()`
const r = await cap.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid)
const j = r.result.value
console.log('params:', JSON.stringify(j.params))
console.log('permissions:', JSON.stringify(j.permissions))
console.log('admins:', JSON.stringify(j.admins))
console.log('id:', j.id, 'slug:', j.slug, 'status:', j.status)
const all = JSON.stringify(j)
const codes = [...all.matchAll(/"(?:code|pin|password|access)[^"]*"\s*:\s*"?([^",}]{2,20})/gi)].map(m=>m[0])
console.log('code-ish:', JSON.stringify(codes))
cap.close()
