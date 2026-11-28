import { readFileSync } from 'node:fs'
const env = Object.fromEntries(readFileSync('vendor/avatar-demo/.env','utf8').split(/\r?\n/).filter(l=>l.includes('=')&&!l.trim().startsWith('#')).map(l=>{const i=l.indexOf('=');return [l.slice(0,i).trim(), l.slice(i+1).trim()]}))
const key = env.SIMLI_API_KEY
const id = '0999a92e-cae2-4b5f-9e90-1084d576ab38'
for (const url of [`https://api.simli.ai/faces/${id}`, 'https://api.simli.ai/faces?include_public=true', 'https://api.simli.ai/faces?all=true', 'https://api.simli.ai/faces/presets']) {
  try {
    const r = await fetch(url, { headers: { 'x-simli-api-key': key } })
    const text = await r.text()
    console.log('\n', url, '->', r.status, text.slice(0,600).replace(/\s+/g,' '))
  } catch (e) { console.log(url, 'ERR', e.message) }
}
