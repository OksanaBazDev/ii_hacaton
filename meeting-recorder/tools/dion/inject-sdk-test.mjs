import { readFileSync } from 'node:fs'
import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
const sid = await cap.waitPageSession()
const sdk = readFileSync('clients/ktalk-extension/simli-client.js','utf8')
const r = await cap.send('Runtime.evaluate', { expression: sdk, returnByValue: true }, sid)
console.log('exception:', JSON.stringify(r.exceptionDetails||null).slice(0,800))
const d = await cap.send('Runtime.evaluate', { expression: `(()=>({simli:typeof window.__Simli}))()`, returnByValue: true }, sid)
console.log(JSON.stringify(d.result.value))
cap.close()
