// FILE: workplace/src/core/publish.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Публикация задачи во внешнюю систему с ретраями и телеметрией.
//   SCOPE: вызов коннектора, повторы, события успеха и ошибки.
//   DEPENDS: src/connectors.ts, src/core/telemetry.ts
//   LINKS: docs/spec.md §5, docs/implementation-plan.md (H2)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { pushTaskVia, type PushResult } from '../connectors.ts'
import { emit } from './telemetry.ts'

export interface PublishOptions {
  retries?: number
  delayMs?: number
  sleep?: (ms: number) => Promise<void>
}

export interface PublishOutcome {
  ok: boolean
  attempts: number
  result?: PushResult
  error?: string
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function publishTask(
  db: Db,
  taskId: string,
  connectorId: string,
  opts: PublishOptions = {},
): Promise<PublishOutcome> {
  const retries = opts.retries ?? 2
  const sleep = opts.sleep ?? defaultSleep
  let lastError = ''

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      const result = await pushTaskVia(db, taskId, connectorId)
      emit(db, {
        type: 'publish.ok',
        entityType: 'task',
        entityId: taskId,
        actor: 'connector',
        payload: { connectorId, attempt, externalId: result.externalId },
      })
      return { ok: true, attempts: attempt, result }
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e)
      emit(db, {
        type: 'publish.failed_attempt',
        entityType: 'task',
        entityId: taskId,
        actor: 'connector',
        payload: { connectorId, attempt, error: lastError },
      })
      if (attempt <= retries) await sleep(opts.delayMs ?? 500)
    }
  }

  emit(db, {
    type: 'publish.failed',
    entityType: 'task',
    entityId: taskId,
    actor: 'connector',
    payload: { connectorId, error: lastError },
  })
  return { ok: false, attempts: retries + 1, error: lastError }
}
