import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
const roots = ['src', 'web', 'scripts', 'tests', 'docs']
const bad = /[РС][\u0080-\u00BF\u0400-\u04FF]{0,1}[°µ±²³´¶·¸¹º»¼½¾¿À-ÿ]/gu
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) { walk(p); continue }
    if (!/\.(ts|html|md|json|py)$/.test(name)) continue
    const text = readFileSync(p, 'utf8')
    const hits = text.match(bad)
    if (hits && hits.length > 3) console.log(p, hits.length, hits.slice(0, 3).join(' '))
  }
}
for (const r of roots) walk(r)
