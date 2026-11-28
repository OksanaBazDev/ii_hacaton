import { readFileSync } from 'node:fs'
const env = Object.fromEntries(readFileSync('vendor/avatar-demo/.env','utf8').split(/\r?\n/).filter(l=>l.includes('=')&&!l.trim().startsWith('#')).map(l=>{const i=l.indexOf('=');return [l.slice(0,i).trim(), l.slice(i+1).trim()]}))
const key = env.SIMLI_API_KEY
const urls = [
  'https://api.simli.ai/compose/faces',
  'https://api.simli.ai/compose/faces/list',
  'https://api.simli.ai/faces',
  'https://api.simli.ai/v1/faces',
  'https://api.simli.ai/compose/avatars',
]
for (const url of urls) {
  for (const h of [{ 'x-simli-api-key': key }, { Authorization: `Bearer ${key}` }]) {
    try {
      const r = await fetch(url, { headers: h })
      const text = await r.text()
      console.log(url, JSON.stringify(h).slice(0,25), '->', r.status, text.slice(0,200).replace(/\s+/g,' '))
      if (r.ok) process.exit(0)
    } catch (e) { console.log(url, 'ERR', e.message) }
  }
}
