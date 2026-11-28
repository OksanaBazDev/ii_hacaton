import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: (...a)=>console.log(...a) })
const sid = await cap.waitPageSession()
const click = await cap.send('Runtime.evaluate', { expression: `(()=>{const vis=el=>el&&el.offsetParent!==null;const b=[...document.querySelectorAll('button,[role=button]')].filter(vis).find(x=>/^войти$/i.test((x.innerText||'').trim()));if(b){b.click();return 'clicked'}return 'none'})()`, returnByValue: true }, sid)
console.log('join:', click.result.value)
await new Promise(r=>setTimeout(r,10000))
const r = await cap.send('Runtime.evaluate', { expression: `(()=>({url:location.href,text:(document.body.innerText||'').slice(0,500),videos:document.querySelectorAll('video').length, audio:document.querySelectorAll('audio').length}))()`, returnByValue: true }, sid)
console.log(JSON.stringify(r.result.value))
cap.close()
