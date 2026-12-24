import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SpendPool } from './budget.js';
import { parseTask } from './schema.js';
import { BridgeError, type Task } from './types.js';
import type { Store, Run } from './store.js';
import { pendingCostCheck, type GenerationCharge } from './providers/openrouter-cost.js';

export const MAX_BATCH_TASKS = 8;
/** Matches the two store execution slots, so a task's runtime clock starts close to when it can run. */
export const BATCH_CONCURRENCY = 2;

export interface BatchResult {
  batchId: string;
  sharedCapUsd: number;
  /** Sum of provider-reported costs over every request in the batch, or null when any request had no reported cost. */
  reportedSpendUsd: number | null;
  /** Sum of actual costs from the OpenRouter generation endpoint, or null when any lookup failed. */
  actualSpendUsd: number | null;
  /** Upper bound charged against the shared cap, including full reservations for unknown costs. */
  committedSpendUsd: number;
  runs: Run[];
}

/** Refuse batches whose tasks could race on the same project file. */
export function assertIndependent(tasks: Task[]): void {
  // A default macOS volume treats Draft.txt and draft.txt, or two Unicode forms of one name, as the same file.
  // Compare folded names on every volume: a refused batch costs nothing, a lost edit was paid for.
  const abs = (t: Task, p: string) => path.join(t.workspaceRoot, p).normalize('NFC').toLowerCase();
  const writers = new Map<string, number>();
  tasks.forEach((t, i) => {
    for (const p of t.writablePaths) {
      const file = abs(t, p);
      if (writers.has(file)) throw new BridgeError('BATCH_PATH_CONFLICT', `Tasks ${writers.get(file)! + 1} and ${i + 1} both write ${p}. Give each file to one task.`);
      writers.set(file, i);
    }
  });
  tasks.forEach((t, i) => {
    for (const p of t.readablePaths) {
      const owner = writers.get(abs(t, p));
      if (owner !== undefined && owner !== i) throw new BridgeError('BATCH_PATH_CONFLICT', `Task ${i + 1} reads ${p}, which task ${owner + 1} writes. Run them in sequence instead.`);
    }
  });
}

/** Validate a batch and give every task the shared cap as its own ceiling. */
export function batchTasks(values: unknown[], sharedCapUsd: number): Task[] {
  if (values.length < 2 || values.length > MAX_BATCH_TASKS) throw new BridgeError('INVALID_BATCH', `A parallel batch needs 2 to ${MAX_BATCH_TASKS} tasks.`);
  if (!Number.isFinite(sharedCapUsd) || sharedCapUsd <= 0 || sharedCapUsd > 1000) throw new BridgeError('INVALID_SPEND', 'Shared cap must be a finite number greater than 0 and no more than 1000 USD');
  const tasks = values.map(v => parseTask({ ...(v as object), maxSpendUsd: sharedCapUsd }));
  if (tasks.some(t => t.provider !== 'openrouter')) throw new BridgeError('INVALID_BATCH', 'Parallel batches support OpenRouter tasks only.');
  if (new Set(tasks.map(t => t.taskId.toLowerCase())).size !== tasks.length) throw new BridgeError('DUPLICATE_TASK', 'Every task in a batch needs its own task ID.');
  assertIndependent(tasks);
  return tasks;
}

/**
 * Run independent tasks concurrently under one shared cap. Each task keeps its
 * own run record, workspace, cancellation marker and result. A failure or
 * cancellation in one task does not stop the others. An aborted signal cancels
 * every task that has not finished. SIGINT and SIGTERM do the same.
 */
export async function delegateBatch(tasks: Task[], sharedCapUsd: number, store: Store, signal?: AbortSignal): Promise<BatchResult> {
  const checked = batchTasks(tasks, sharedCapUsd);
  const { delegate } = await import('./runner.js');
  const pool = new SpendPool(sharedCapUsd);
  const batchId = randomUUID();
  const runs: Run[] = new Array(checked.length);
  let next = 0;
  // Each running task consumes a termination signal for itself. The batch must also stop its queued tasks.
  const stop = new AbortController();
  const cancel = () => stop.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  process.once('SIGTERM', cancel);
  process.once('SIGINT', cancel);
  const worker = async () => {
    for (let i = next++; i < checked.length; i = next++) {
      const task = checked[i]!;
      const batch = { id: batchId, index: i, size: checked.length, sharedCapUsd };
      const billing: GenerationCharge[] = [];
      try {
        runs[i] = await delegate(task, store, stop.signal, { budget: pool, batch, billing });
      } catch (error) {
        // delegate throws only before a record exists or when finalization fails; report it in place.
        const now = new Date().toISOString();
        runs[i] = {
          id: task.taskId, correlationId: task.correlationId, state: 'FAILED', task, instructionHash: '', pid: process.pid,
          createdAt: now, updatedAt: now, batch,
          // The task may have spent money before it failed. Its actual cost is unknown, not zero.
          ...(billing.length ? { costCheck: pendingCostCheck(billing) } : {}),
          error: { code: error instanceof BridgeError ? error.code : 'EXECUTION_ERROR', message: error instanceof BridgeError ? error.message : 'Execution failed' },
        };
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, checked.length) }, worker));
  } finally {
    signal?.removeEventListener('abort', cancel);
    process.removeListener('SIGTERM', cancel);
    process.removeListener('SIGINT', cancel);
  }
  const reportedSpendUsd = pool.hasUnknownCost() ? null : pool.reportedUsd();
  // Runs that sent no request have no costCheck and cost nothing.
  const actual = runs.map(r => (r.costCheck ? r.costCheck.actualUsd : 0));
  const actualSpendUsd = actual.some(v => v === null) ? null : actual.reduce<number>((a, v) => a + v!, 0);
  return { batchId, sharedCapUsd, reportedSpendUsd, actualSpendUsd, committedSpendUsd: pool.committedUsd(), runs };
}
