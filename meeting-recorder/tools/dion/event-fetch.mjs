import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
await cap.waitPageSession()
const r = await cap.evalOnPage(`(async()=>{
  const res = await fetch('https://api.dion.vc/conference/v2/events/slug/ivan-kotelnikov', {credentials:'include'});
  const text = await res.text();
  return {status:res.status, len:text.length, head:text.slice(0,600)};
})()`)
console.log(JSON.stringify(r))
cap.close()
