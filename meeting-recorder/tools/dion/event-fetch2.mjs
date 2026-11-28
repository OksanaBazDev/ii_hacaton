import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const expr = `(async()=>{
  const res = await fetch('https://api.dion.vc/conference/v2/events/slug/ivan-kotelnikov', {credentials:'include'});
  const text = await res.text();
  let json=null; try{json=JSON.parse(text)}catch(e){}
  return {status:res.status, len:text.length, json};
})()`
const r = await cap.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid)
const val = r.result && r.result.value
console.log('status', val && val.status, 'len', val && val.len)
if (val && val.json) {
  const j = val.json
  console.log('keys:', Object.keys(j).join(','))
  for (const k of Object.keys(j)) {
    const s = JSON.stringify(j[k])
    if (/access|pass|code|pin|password|guest|public/i.test(k) || /access|pass|code|pin/i.test(s||'')) console.log(k, '=', (s||'').slice(0,300))
  }
  console.log('settings:', JSON.stringify(j.settings || j.event_settings || j.conference || {}).slice(0,800))
} else {
  console.log('text:', val && val.json)
}
cap.close()
