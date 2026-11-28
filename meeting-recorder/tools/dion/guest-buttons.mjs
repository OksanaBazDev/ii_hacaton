import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `(()=>{const vis=e=>e.offsetParent!==null;return [...document.querySelectorAll('button,[role=button]')].filter(vis).map((b,i)=>({i,id:b.id||'',testid:b.getAttribute('data-testid')||'',label:b.getAttribute('aria-label')||'',text:(b.innerText||'').trim().slice(0,25)})).filter(x=>/mic|cam|камер|микроф/i.test(x.id+x.testid+x.label+x.text))})()`, returnByValue: true }, sid)
console.log(JSON.stringify(r.result.value))
cap.close()
