import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const files = [
  'README.md',
  'docs/progress.md',
  'docs/final-report.md',
  'docs/spec.md',
  'docs/implementation-plan.md',
  'docs/hackathon-fit.md',
  'docs/reuse-map.md',
  'docs/agent-runtime.md',
]

let bad = 0
for (const file of files) {
  if (!existsSync(file)) {
    console.log('нет файла:', file)
    bad++
    continue
  }
  const text = readFileSync(file, 'utf8')
  for (const match of text.matchAll(/\]\(([^)]+)\)/g)) {
    const target = match[1].split('#')[0].trim()
    if (!target || /^https?:|^mailto:/.test(target)) continue
    const full = resolve(dirname(file), target)
    if (!existsSync(full)) {
      console.log(`битая ссылка: ${file} -> ${target}`)
      bad++
    }
  }
}
console.log(bad === 0 ? 'все ссылки живые' : `битых ссылок: ${bad}`)
