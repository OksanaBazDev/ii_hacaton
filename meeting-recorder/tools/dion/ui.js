// видимые кнопки/инпуты страницы (для калибровки селекторов бота)
return (()=>{const vis=el=>{const r=el.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(el).visibility!=="hidden"};
const q=s=>[...document.querySelectorAll(s)].filter(vis);
return {url:location.href,title:document.title,
 buttons:q('button,[role=button]').map(b=>({t:(b.innerText||'').trim().slice(0,40),a:b.getAttribute('aria-label'),d:b.getAttribute('data-testid')||b.getAttribute('data-test-id'),dis:b.disabled})).filter(b=>b.t||b.a||b.d),
 inputs:q('input,textarea').map(i=>({type:i.type,ph:i.placeholder,name:i.name,v:i.value&&i.value.slice(0,30)})),
 h:q('h1,h2,h3').map(h=>h.innerText.trim().slice(0,60))};})()
