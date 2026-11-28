import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
import { writeFileSync } from 'node:fs'
const frame = Buffer.from(await (await fetch('http://127.0.0.1:8780/frame.jpg')).arrayBuffer()).toString('base64')
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const expr = `(async()=>{const c=Array.from(document.querySelectorAll('canvas')).find(x=>x.width===1024&&x.height===576);if(!c)return 'no-canvas';const bin=atob(${JSON.stringify(frame)});const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);const bmp=await createImageBitmap(new Blob([u],{type:'image/jpeg'}));c.getContext('2d').drawImage(bmp,0,0,c.width,c.height);return 'drawn'})()`
const r = await cap.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid, 20000)
console.log('draw:', r.result && r.result.value)
const d = await cap.send('Runtime.evaluate', { expression: `(()=>{const c=Array.from(document.querySelectorAll('canvas')).find(x=>x.width===1024&&x.height===576);return c?c.toDataURL('image/png'):null})()`, returnByValue: true }, sid)
if (d.result.value) writeFileSync('C:/Users/IKotelnikov/Desktop/Projects/my-agentic-workspace/workplace/docs/e2e/canvas-inline.png', Buffer.from(d.result.value.split(',')[1],'base64'))
console.log('saved')
cap.close()
