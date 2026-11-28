import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canTransition, isValidKind, isValidExecutor } from '../../src/core/task-model.ts'
import { applyHooks, type HookRule } from '../../src/core/hooks.ts'

test('разрешённые переходы статусов', () => {
  assert.equal(canTransition('inbox', 'todo'), true)
  assert.equal(canTransition('todo', 'in_progress'), true)
  assert.equal(canTransition('in_progress', 'review'), true)
  assert.equal(canTransition('review', 'done'), true)
})

test('запрещённые переходы', () => {
  assert.equal(canTransition('draft', 'done'), false)
  assert.equal(canTransition('done', 'in_progress'), false)
  assert.equal(canTransition('inbox', 'review'), false)
})

test('валидация вида и исполнителя', () => {
  assert.equal(isValidKind('control'), true)
  assert.equal(isValidKind('что-то'), false)
  assert.equal(isValidExecutor('agent'), true)
  assert.equal(isValidExecutor('robot'), false)
})

const rules: HookRule[] = [
  { id: 'control-review', name: 'контроль → review', when: { kind: 'control' }, then: { status: 'review', requireApproval: true } },
  { id: 'agent-high', name: 'агент high', when: { executor: 'agent', priority: 'high' }, then: { requireApproval: true } },
]

test('хук на контроль ставит review и требует подтверждения', () => {
  const res = applyHooks(rules, { kind: 'control', executor: 'human', tenantId: 'alfa', title: 'Проверить КП', priority: 'normal' })
  assert.equal(res.patch.status, 'review')
  assert.equal(res.requireApproval, true)
  assert.deepEqual(res.fired, ['control-review'])
})

test('хук по приоритету не срабатывает на human', () => {
  const res = applyHooks(rules, { kind: 'own', executor: 'human', tenantId: 'alfa', title: 'x', priority: 'high' })
  assert.equal(res.fired.length, 0)
  assert.equal(res.requireApproval, false)
})

test('правила применяются по порядку и меняют executor', () => {
  const chain: HookRule[] = [
    { id: 'a', name: 'a', when: { kind: 'own' }, then: { executor: 'agent' } },
    { id: 'b', name: 'b', when: { executor: 'agent' }, then: { priority: 'high' } },
  ]
  const res = applyHooks(chain, { kind: 'own', executor: 'human', tenantId: 'alfa', title: 'x', priority: 'normal' })
  assert.deepEqual(res.fired, ['a', 'b'])
  assert.equal(res.patch.priority, 'high')
})
