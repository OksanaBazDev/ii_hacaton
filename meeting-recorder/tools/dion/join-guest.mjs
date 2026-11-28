// Гостевой вход в событие Dion: имя + «Войти как гость».
import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'

const port = Number(process.env.BOT_PORT || 9333)
const name = process.env.BOT_NAME || 'Аватар'
const cap = await attachCapture({ port, broker: 'http://127.0.0.1:17340', platform: 'dion', log: (...a) => console.log(...a) })
await cap.waitPageSession()

const state = await cap.evalOnPage(`(()=>{
  const input=[...document.querySelectorAll('input')].find(i=>/имя/i.test(i.placeholder||i.getAttribute('aria-label')||''));
  if(input){
    const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    setter.call(input, ${JSON.stringify(name)});
    input.dispatchEvent(new Event('input',{bubbles:true}));
    input.dispatchEvent(new Event('change',{bubbles:true}));
  }
  const vis=el=>el&&el.offsetParent!==null;
  const btn=[...document.querySelectorAll('button,[role=button]')].filter(vis).find(b=>/войти как гость/i.test(b.innerText||''));
  if(btn) btn.click();
  return {filled:!!input, clicked:!!btn, url:location.href};
})()`)
console.log(JSON.stringify(state))
await new Promise((r) => setTimeout(r, 5000))
const after = await cap.evalOnPage(`(()=>({url:location.href,text:(document.body.innerText||'').slice(0,400)}))()`)
console.log(JSON.stringify(after))
cap.close()
