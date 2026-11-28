import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `(()=>{const vis=el=>el&&el.offsetParent!==null;return [...document.querySelectorAll('button')].filter(vis).map((b,i)=>({i,testid:b.getAttribute('data-testid')||'',label:b.getAttribute('aria-label')||'',title:b.title||'',cls:String(b.className).slice(0,50),html:b.innerHTML.slice(0,60)}))})()`, returnByValue: true }, sid)
const arr = r.result.value || []
console.log('buttons:', arr.length)
for (const b of arr.slice(0,40)) console.log(b.i, JSON.stringify(b))
cap.close()
