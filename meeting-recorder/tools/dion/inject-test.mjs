import { readInject } from '../../tools/ktalk/cdp-core.mjs'
import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: (...a)=>console.log(...a) })
const sid = await cap.waitPageSession()
const src = readInject('dion')
const r = await cap.send('Runtime.evaluate', { expression: src, returnByValue: true }, sid)
console.log('exception:', JSON.stringify(r.exceptionDetails || null).slice(0,600))
const d = await cap.send('Runtime.evaluate', { expression: `(()=>({avatar:typeof window.__mrAvatarInit, dion:!!window.__mrDionInjected}))()`, returnByValue: true }, sid)
console.log('globals:', JSON.stringify(d.result.value))
cap.close()
