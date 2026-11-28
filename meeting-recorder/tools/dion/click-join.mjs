import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: (...a)=>console.log(...a) })
await cap.waitPageSession()
console.log(await cap.evalOnPage(`(()=>{const vis=el=>el&&el.offsetParent!==null;const b=[...document.querySelectorAll('button,[role=button]')].filter(vis).find(x=>/^войти$/i.test((x.innerText||'').trim()));if(b){b.click();return 'clicked'}return 'no-button'})()`))
await new Promise(r=>setTimeout(r,6000))
console.log(JSON.stringify(await cap.evalOnPage(`(()=>({url:location.href,text:(document.body.innerText||'').slice(0,500),videos:document.querySelectorAll('video').length}))()`)))
cap.close()
