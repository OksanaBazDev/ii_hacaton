// FILE: workplace/src/core/task-create.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Создание задачи с применением хуков и записью телеметрии.
//   SCOPE: снимок задачи → правила → создание с патчем, события.
//   DEPENDS: src/core/task-model.ts, src/core/hooks.ts, src/core/telemetry.ts
//   LINKS: docs/implementation-plan.md (A1, A3, A4)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { createTask, type NewTask, type TaskStatus } from './task-model.ts'
import { applyHooks, type HookRule } from './hooks.ts'
import { emit } from './telemetry.ts'

export interface CreateResult {
  id: string
  status: TaskStatus
  fired: string[]
  requireApproval: boolean
}

export function createTaskWithHooks(db: Db, input: NewTask, rules: HookRule[]): CreateResult {
  const outcome = applyHooks(rules, {
    kind: input.kind ?? 'own',
    executor: input.executor ?? 'human',
    tenantId: input.tenantId,
    title: input.title,
    priority: input.priority ?? 'normal',
  })

  const merged: NewTask = {
    ...input,
    kind: (outcome.patch.kind as NewTask['kind']) ?? input.kind,
    executor: (outcome.patch.executor as NewTask['executor']) ?? input.executor,
    priority: (outcome.patch.priority as NewTask['priority']) ?? input.priority,
    status: (outcome.patch.status as TaskStatus) ?? input.status,
  }

  const created = createTask(db, merged)
  if (outcome.fired.length > 0) {
    emit(db, {
      type: 'task.hook_applied',
      entityType: 'task',
      entityId: created.id,
      actor: 'hooks',
      payload: { fired: outcome.fired, requireApproval: outcome.requireApproval, tenantId: input.tenantId },
    })
  }
  return { id: created.id, status: created.status, fired: outcome.fired, requireApproval: outcome.requireApproval }
}

