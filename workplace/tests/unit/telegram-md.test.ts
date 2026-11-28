import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mdToHtml } from '../../src/api/telegram.ts'

test('markdown превращается в telegram html', () => {
  assert.equal(mdToHtml('**жирный**'), '<b>жирный</b>')
  assert.equal(mdToHtml('*курсив*'), '<i>курсив</i>')
  assert.equal(mdToHtml('`код`'), '<code>код</code>')
  assert.equal(mdToHtml('[ссылка](https://example.com)'), '<a href="https://example.com">ссылка</a>')
  assert.match(mdToHtml('```\nconst a = 1 < 2\n```'), /<pre>const a = 1 &lt; 2<\/pre>/)
  assert.equal(mdToHtml('a & b'), 'a &amp; b')
  assert.equal(mdToHtml('**a** и *b*'), '<b>a</b> и <i>b</i>')
})
