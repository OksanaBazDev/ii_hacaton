import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const r = await cap.send('Runtime.evaluate', { expression: `(()=>{const vis=el=>el&&el.offsetParent!==null;return [...document.querySelectorAll('*')].filter(vis).map(e=>({tag:e.tagName,label:(e.getAttribute('aria-label')||'').slice(0,50),title:(e.title||'').slice(0,50),text:(e.childElementCount===0?(e.textContent||'').trim():'').slice(0,30),cls:(e.className&&String(e.className)).slice(0,40)})).filter(x=>/камер|микрофон|camera|mic|видео/i.test(x.label+x.title+x.text)).slice(0,40)})()`, returnByValue: true }, sid)
console.log(JSON.stringify(r.result.value, null, 1).slice(0,3000))
cap.close()
