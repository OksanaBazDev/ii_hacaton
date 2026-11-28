import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'

const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: (...a) => console.log(...a) })
await cap.waitPageSession()
const data = await cap.evalOnPage(`(async()=>{
  const ev = await (await fetch('https://api.dion.vc/conference/v2/events/slug/ivan-kotelnikov')).json();
  const flat = {};
  for (const [k,v] of Object.entries(ev)) flat[k] = (v && typeof v === 'object') ? JSON.stringify(v).slice(0,300) : v;
  return flat;
})()`)
console.log(JSON.stringify(data, null, 2).slice(0, 4000))
cap.close()
