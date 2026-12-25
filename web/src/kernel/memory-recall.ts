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

// Key names only: the values can hold private memories.
function describe(value: unknown): string {
  if (value === null || typeof value !== 'object') return value === null ? 'null' : typeof value;
  return `object with keys: ${Object.keys(value).slice(0, 10).join(', ') || 'none'}`;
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

/**
 * Check that memories can be read. It looks up an ID that doesn't exist, so it
 * returns no memories and shouldn't count as a use of any. The reason is safe
 * to show publicly; the details go to the log.
 */
export async function checkMemoryRead(
  mem: MemoryServiceBinding | undefined,
  tenantId: string,
  timeoutMs = 2_000,
): Promise<MemoryReadStatus> {
  if (!mem) return { status: 'not_configured' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<MemoryReadStatus>((resolve) => {
    timer = setTimeout(() => {
      console.error(`[memory] health check timed out after ${timeoutMs}ms`);
      resolve({ status: 'error', reason: 'timeout' });
    }, timeoutMs);
  });
  const read = recallFragments(mem, tenantId, { id: 'health-check-does-not-exist', limit: 1 }).then(
    (): MemoryReadStatus => ({ status: 'ok' }),
    (err): MemoryReadStatus => ({
      status: 'error',
      reason: err instanceof MemoryFormatError ? 'unknown_format' : 'unavailable',
    }),
  );
  try {
    return await Promise.race([read, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
