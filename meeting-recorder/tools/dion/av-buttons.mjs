import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `(()=>{const vis=el=>el&&el.offsetParent!==null;return [...document.querySelectorAll('button,[role=button]')].filter(vis).map(b=>({label:(b.getAttribute('aria-label')||'').slice(0,60),text:(b.innerText||'').trim().slice(0,40),title:(b.title||'').slice(0,40)})).filter(x=>/камер|микрофон|camera|mic/i.test(x.label+x.text+x.title))})()`, returnByValue: true }, sid)
console.log(JSON.stringify(r.result.value, null, 1))
cap.close()
