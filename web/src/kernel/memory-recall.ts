// The one place that calls MemoryServiceBinding.recall().
//
// Memory services answer in one of two formats: a plain list, or an object
// with the list under `fragments`. Code that assumed a list lost every memory
// when the service switched, mostly without an error, because callers catch
// and carry on. recall() is typed as either format, so using its result as a
// list without going through here fails the typecheck.

import type { MemoryFragmentResult, MemoryRecallQuery, MemoryServiceBinding } from '../types.js';

/** The service answered, but in neither known format. */
export class MemoryFormatError extends Error {
  constructor(value: unknown) {
    super(`memory service returned an unknown recall format (${describe(value)})`);
    this.name = 'MemoryFormatError';
  }
}

// No key names or values: either could hold private memories.
function describe(value: unknown): string {
  if (value === null) return 'null';
  return typeof value === 'object' ? `object with ${Object.keys(value).length} keys` : typeof value;
}

function toFragments(value: unknown): MemoryFragmentResult[] {
  if (Array.isArray(value)) return value;
  const fragments = (value as { fragments?: unknown } | null | undefined)?.fragments;
  if (Array.isArray(fragments)) return fragments;
  throw new MemoryFormatError(value);
}

/**
 * Recall memories as a list, whichever format the service uses. Logs and
 * rethrows failures, because many callers catch them without logging.
 */
export async function recallFragments(
  mem: MemoryServiceBinding,
  tenantId: string,
  query: MemoryRecallQuery,
): Promise<MemoryFragmentResult[]> {
  try {
    return toFragments(await mem.recall(tenantId, query));
  } catch (err) {
    console.error('[memory] recall failed:', err instanceof Error ? err.message : String(err));
    throw err;
  }
}

export type MemoryReadStatus =
  | { status: 'ok' | 'not_configured' }
  | { status: 'error'; reason: 'unknown_format' | 'timeout' | 'unavailable' };

/** Settle with `onTimeout()` if the promise takes longer than `ms`. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Check that the memory service answers in a known format. It looks up an ID
 * that doesn't exist, because a real search would count as using the memories
 * it finds. So it misses failures that affect only searches. The reason is
 * safe to show publicly; the details go to the log.
 */
export async function checkMemoryRead(
  mem: MemoryServiceBinding | undefined,
  tenantId: string,
  timeoutMs = 2_000,
): Promise<MemoryReadStatus> {
  if (!mem) return { status: 'not_configured' };
  const read = recallFragments(mem, tenantId, { id: 'health-check-does-not-exist', limit: 1 }).then(
    (): MemoryReadStatus => ({ status: 'ok' }),
    (err): MemoryReadStatus => ({
      status: 'error',
      reason: err instanceof MemoryFormatError ? 'unknown_format' : 'unavailable',
    }),
  );
  return withTimeout(read, timeoutMs, () => {
    console.error(`[memory] health check timed out after ${timeoutMs}ms`);
    return { status: 'error', reason: 'timeout' };
  });
}
