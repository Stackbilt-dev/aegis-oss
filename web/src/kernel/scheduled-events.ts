// Scheduled work on the event inbox (#100, step 5). Opt-in.
//
// - A core scheduled task can run from a timer instead of the hourly cycle.
//   List it in createAegisApp({ eventTasks }) so the cycle skips it, create a
//   recurring timer with kind SCHEDULED_TASK_EVENT and payload { task }, and
//   wrap the runner's handler in withScheduledEvents().
// - Peer-agent messages (agent_inbox) can each become an event, instead of
//   being polled by the 'inbox' task. List 'inbox' in eventTasks, and add
//   createInboxForwardTask() to your scheduledTasks.
//
// Events are at-least-once, so a task can run again if its run dies before
// the event is settled.

import type { EdgeEnv } from './dispatch.js';
import { DEFAULT_MAX_ATTEMPTS, normalizePrincipal, type AgentEvent } from './events.js';
import { resolveOutcomes, type BatchHandler, type RunContext, type RunOutcome } from './runner.js';
import { assertEventTasks, runScheduledTask } from './scheduled/index.js';
import { ackInboxMessage, processInboxMessage, type InboxMessage } from './scheduled/inbox-processor.js';

export const SCHEDULED_TASK_EVENT = 'scheduled_task';
export const INBOX_MESSAGE_EVENT = 'agent_message';
export const INBOX_EVENT_SOURCE = 'agent_inbox';

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 1000) || 'unknown error';
const changes = (result: unknown): number =>
  Number((result as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0);

async function runTaskEvent(event: AgentEvent, env: EdgeEnv, tasks: ReadonlySet<string>): Promise<RunOutcome> {
  const payload = event.payload as { task?: unknown; timer?: { created_by?: unknown } } | null;
  // fireDueTimers writes payload.timer itself, so a timer's own payload can't forge it.
  const creator = payload?.timer?.created_by;
  if (creator !== 'system' && creator !== 'operator') {
    return { status: 'failed', error: 'only system and operator timers can run scheduled tasks' };
  }
  const task = payload?.task;
  if (typeof task !== 'string' || !tasks.has(task)) {
    return { status: 'failed', error: 'scheduled task is not in the allowed list' };
  }
  const result = await runScheduledTask(env, task);
  // Not retried: tasks aren't all safe to repeat. The next occurrence tries again, as the next cycle would.
  return result?.status === 'ok' ? { status: 'done' } : { status: 'failed', error: result?.error ?? `unknown task ${task}` };
}

async function runInboxEvent(event: AgentEvent, env: EdgeEnv): Promise<RunOutcome> {
  const id = event.sourceId;
  if (!id) return { status: 'failed', error: 'inbox event has no message id' };
  // Already handled (e.g. by an earlier attempt or the hourly task): nothing to do.
  const message = await env.db.prepare(
    `SELECT id, sender, recipient, channel, msg_type, subject, body, created_at FROM agent_inbox
      WHERE id = ? AND (recipient = 'aegis' OR recipient = 'all') AND acked_at IS NULL`,
  ).bind(id).first<InboxMessage>();
  if (!message) return { status: 'done' };
  try {
    await processInboxMessage(message, env);
    return { status: 'done' };
  } catch (error) {
    if (event.attempts < event.maxAttempts) return { status: 'retry', error: errorText(error) };
    // Out of attempts: ack it, as the hourly task does after an error. The failed event keeps the reason.
    await ackInboxMessage(env.db, id);
    return { status: 'failed', error: errorText(error) };
  }
}

/**
 * Wrap a runner handler so it also runs scheduled-task and inbox-message
 * events. Every other event goes to `inner`. Put this outside withOutbox() and
 * withApprovals(). If `inner` throws, only its own events are retried, so a
 * task doesn't run again because of an unrelated failure.
 */
export function withScheduledEvents<A extends unknown[]>(
  opts: {
    env: (...args: A) => EdgeEnv;
    /** Core tasks that timers may run. Default none. */
    tasks?: readonly string[];
  },
  inner: (events: AgentEvent[], ctx: RunContext, ...args: A) => ReturnType<BatchHandler>,
): (events: AgentEvent[], ctx: RunContext, ...args: A) => Promise<Record<string, RunOutcome>> {
  const tasks = assertEventTasks(opts.tasks ?? []);
  return async (events, ctx, ...args) => {
    const isTask = (e: AgentEvent) => e.source === 'timer' && e.kind === SCHEDULED_TASK_EVENT;
    const isInbox = (e: AgentEvent) => e.source === INBOX_EVENT_SOURCE && e.kind === INBOX_MESSAGE_EVENT;
    const rest = events.filter((e) => !isTask(e) && !isInbox(e));
    const outcomes = new Map<string, RunOutcome>();

    if (rest.length > 0) {
      try {
        for (const [id, outcome] of resolveOutcomes(rest, await inner(rest, ctx, ...args))) outcomes.set(id, outcome);
      } catch (error) {
        console.error('[scheduled-events] handler failed:', errorText(error));
        for (const e of rest) outcomes.set(e.id, { status: 'retry', error: errorText(error) });
      }
    }

    for (const event of events) {
      if (outcomes.has(event.id)) continue;
      if (ctx.signal.aborted) {
        outcomes.set(event.id, { status: 'retry', error: 'lease lost before this event ran' });
        continue;
      }
      try {
        const env = opts.env(...args);
        outcomes.set(event.id, isTask(event) ? await runTaskEvent(event, env, tasks) : await runInboxEvent(event, env));
      } catch (error) {
        outcomes.set(event.id, { status: 'retry', error: errorText(error) });
      }
    }
    return Object.fromEntries(outcomes);
  };
}

/**
 * Add an event for each unread agent_inbox message to AEGIS that doesn't have
 * one yet, oldest first. Messages stay unread until their event is handled.
 * These events share a created_at, and claimBatch breaks ties by id, so their
 * ids are numbered to keep that order.
 * Use one principal: each principal gets its own event for a message.
 */
export async function forwardInboxMessages(
  db: D1Database,
  opts: { principal?: string; limit?: number; now?: Date } = {},
): Promise<number> {
  const principal = normalizePrincipal(opts.principal);
  const limit = opts.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('inbox forward: limit must be an integer from 1 to 500');
  const now = (opts.now ?? new Date()).toISOString();
  const result = await db.prepare(
    `INSERT INTO agent_events (id, principal, source, source_id, kind, payload, status, attempts, max_attempts, available_at, created_at, updated_at)
     SELECT printf('inbox-%09d-', row_number() OVER (ORDER BY i.created_at, i.id)) || lower(hex(randomblob(16))),
            ?, ?, i.id, ?, '{}', 'pending', 0, ?, ?, ?, ?
       FROM agent_inbox AS i
      WHERE (i.recipient = 'aegis' OR i.recipient = 'all') AND i.acked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM agent_events WHERE principal = ? AND source = ? AND source_id = i.id)
      ORDER BY i.created_at, i.id LIMIT ?
     ON CONFLICT (principal, source, source_id) DO NOTHING`,
  ).bind(
    principal, INBOX_EVENT_SOURCE, INBOX_MESSAGE_EVENT, DEFAULT_MAX_ATTEMPTS, now, now, now,
    principal, INBOX_EVENT_SOURCE, limit,
  ).run();
  return changes(result);
}

/**
 * A scheduled task (createAegisApp({ scheduledTasks })) that forwards unread
 * messages every tick. Pass `notify` to wake the runner, e.g.
 * (env, p) => notifyRunner(env.AGENT_RUNNER, p). Afterwards it throws if any
 * message is still unread but its event failed: that message won't be
 * forwarded again, so the problem has to show up in task_runs.
 */
export function createInboxForwardTask<TEnv extends EdgeEnv = EdgeEnv>(opts: {
  name?: string;
  principal?: string;
  limit?: number;
  notify?: (env: TEnv, principal: string) => Promise<void>;
} = {}): { name: string; phase: 'heartbeat'; run: (env: TEnv) => Promise<void> } {
  const principal = normalizePrincipal(opts.principal);
  return {
    name: opts.name ?? 'agent-inbox-forward',
    phase: 'heartbeat',
    run: async (env) => {
      const forwarded = await forwardInboxMessages(env.db, { principal, limit: opts.limit });
      if (forwarded > 0) await opts.notify?.(env, principal);
      const stuck = await env.db.prepare(
        `SELECT COUNT(*) AS n FROM agent_inbox AS i
           JOIN agent_events AS e ON e.principal = ? AND e.source = ? AND e.source_id = i.id
          WHERE (i.recipient = 'aegis' OR i.recipient = 'all') AND i.acked_at IS NULL AND e.status = 'failed'`,
      ).bind(principal, INBOX_EVENT_SOURCE).first<{ n: number }>();
      if (Number(stuck?.n ?? 0) > 0) {
        throw new Error(`${stuck?.n} agent message(s) are still unread but their events failed; see docs/agent-events.md`);
      }
    },
  };
}
