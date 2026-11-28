// Outbox for the always-on run model (#100, step 3).
//
// Queueing. withOutbox() wraps a runner handler. The handler calls
// ctx.outbox.send(); messages are held in memory until it returns, then
// committed with the run's outcome (send / silent / ask) in one db.batch().
// A message answers one event and is queued only if:
//   - the event's outcome is final for this run (not 'retry');
//   - this run still holds the event's claim, so a run that lost its lease
//     queues nothing;
//   - no earlier run queued messages for the event. A run that commits and
//     then dies before its events settle is re-run; the re-run adds nothing.
// A handler that throws queues nothing.
//
// Sending. dispatchOutbox() claims one message at a time under a lease and
// calls the channel's send(). Delivery is at least once: a dispatcher that
// dies after sending leaves the message to be sent again, so every attempt
// carries the same idempotency key (the message id). Each claim also inserts
// an agent_outbox_attempts row in the same batch. The rate limit counts those
// rows inside the claim, so retries count and concurrent dispatchers can't
// both slip under it.
//
// Nothing in core queues or sends through the outbox until you wire it in.

import { normalizePrincipal, type AgentEvent } from './events.js';
import { resolveOutcomes, type RunContext, type RunOutcome } from './runner.js';
import { APPROVAL_DEFER_PREFIX } from './approvals.js';
import type { EdgeEnv } from './dispatch.js';

export type OutboxPriority = 'high' | 'normal' | 'low';
export type OutboxStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'folded';
export type RunOutcomeKind = 'send' | 'silent' | 'ask';

export interface OutboxMessage {
  id: string;
  principal: string;
  run_id: string | null;
  event_id: string | null;
  channel: string;
  recipient: string;
  subject: string | null;
  body: string;
  priority: OutboxPriority;
  status: OutboxStatus;
  digest_id: string | null;
  attempts: number;
  max_attempts: number;
  claim_id: string | null;
  lease_until: string | null;
  send_after: string;
  sent_at: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentRun {
  run_id: string;
  principal: string;
  outcome: RunOutcomeKind;
  events: number;
  requested: number;
  messages: number;
  error: string | null;
  created_at: string;
}

export interface SendInput {
  /**
   * The event this message answers. Always required: withApprovals gives the
   * handler only part of the batch, so "the only event" would be ambiguous.
   */
  eventId: string;
  channel: string;
  recipient: string;
  subject?: string;
  body: string;
  /** high: ignores quiet hours. low: may be folded into a digest. Default normal. */
  priority?: OutboxPriority;
  sendAfter?: Date;
  /** 1–20. Default 5. */
  maxAttempts?: number;
}

export interface RunOutbox {
  /** Queue a message. Nothing is stored until the handler returns. Throws on invalid input. */
  send(message: SendInput): void;
}

export type OutboxRunContext = RunContext & { outbox: RunOutbox };
export type OutboxHandlerResult = void | null | RunOutcome | Record<string, RunOutcome>;
export type OutboxHandler<A extends unknown[]> = (
  events: AgentEvent[], ctx: OutboxRunContext, ...args: A
) => Promise<OutboxHandlerResult>;

/** A validated message, held in memory until the run commits. */
export interface BufferedMessage {
  eventId: string;
  channel: string;
  recipient: string;
  subject: string | null;
  body: string;
  priority: OutboxPriority;
  sendAfter: Date | null;
  maxAttempts: number;
}

export const OUTBOX_FAILED_AGENDA_PREFIX = '[MESSAGE FAILED]';
export const MAX_MESSAGES_PER_RUN = 50;
export const MAX_OUTBOX_BODY_BYTES = 16 * 1024;
export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 5;
const MAX_OUTBOX_ATTEMPTS = 20;
const MAX_RECIPIENT_CHARS = 500;
const MAX_SUBJECT_CHARS = 200;
const MAX_ERROR_CHARS = 1000;
const CHANNEL_PATTERN = /^[\w.-]{1,64}$/;
// ISO text sorts correctly only for years 1970–9999 (see timers.ts).
const MAX_DATE_MS = Date.UTC(9999, 11, 31, 23, 59, 59);

const changes = (result: unknown): number =>
  Number((result as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0);
const errorText = (err: unknown): string =>
  (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_CHARS) || 'unknown error';

// ─── Queueing ────────────────────────────────────────────────

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`outbox: ${field} is required`);
  if (value.length > max) throw new Error(`outbox: ${field} exceeds ${max} characters`);
  return value.trim();
}

function validateMessage(events: AgentEvent[], input: SendInput): BufferedMessage {
  const { eventId } = input;
  if (typeof eventId !== 'string' || !eventId) throw new Error('outbox: eventId is required');
  if (!events.some((e) => e.id === eventId)) throw new Error('outbox: eventId is not in this run');
  const channel = text(input.channel, 'channel', 64);
  if (!CHANNEL_PATTERN.test(channel)) throw new Error(`outbox: channel must match ${CHANNEL_PATTERN.source}`);
  const recipient = text(input.recipient, 'recipient', MAX_RECIPIENT_CHARS);
  if (typeof input.body !== 'string' || !input.body.trim()) throw new Error('outbox: body is required');
  if (new TextEncoder().encode(input.body).length > MAX_OUTBOX_BODY_BYTES) {
    throw new Error(`outbox: body exceeds ${MAX_OUTBOX_BODY_BYTES} bytes`);
  }
  const priority = input.priority ?? 'normal';
  if (priority !== 'high' && priority !== 'normal' && priority !== 'low') {
    throw new Error('outbox: priority must be high, normal or low');
  }
  const sendAfter = input.sendAfter ?? null;
  if (sendAfter !== null && (!(sendAfter instanceof Date) || !(sendAfter.getTime() >= 0 && sendAfter.getTime() <= MAX_DATE_MS))) {
    throw new Error('outbox: sendAfter must be a Date between 1970 and 9999');
  }
  const maxAttempts = input.maxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_OUTBOX_ATTEMPTS) {
    throw new Error(`outbox: maxAttempts must be an integer from 1 to ${MAX_OUTBOX_ATTEMPTS}`);
  }
  return {
    eventId, channel, recipient, body: input.body, priority, sendAfter, maxAttempts,
    subject: input.subject == null ? null : text(input.subject, 'subject', MAX_SUBJECT_CHARS),
  };
}

/**
 * Run a handler with a buffering outbox, without touching a database. Shared
 * by withOutbox() and evaluateOutbox(), so an eval applies the same rules.
 * `messages` excludes messages for events that will be retried. Pass `buffer`
 * to see what was sent even when the handler throws.
 */
export async function collectRun<A extends unknown[]>(
  handler: OutboxHandler<A>, events: AgentEvent[], ctx: RunContext, args: A,
  buffer: BufferedMessage[] = [],
): Promise<{ outcomes: Map<string, RunOutcome>; messages: BufferedMessage[]; requested: number; askedEventIds: string[] }> {
  let open = true;
  const outbox: RunOutbox = {
    send(message) {
      // A send after the handler returned could never be committed.
      if (!open) throw new Error('outbox: the run has already ended');
      if (buffer.length >= MAX_MESSAGES_PER_RUN) throw new Error(`outbox: a run can send at most ${MAX_MESSAGES_PER_RUN} messages`);
      buffer.push(validateMessage(events, message));
    },
  };
  let result: OutboxHandlerResult;
  try {
    result = await handler(events, { ...ctx, outbox }, ...args);
  } finally {
    open = false;
  }
  const outcomes = resolveOutcomes(events, result);
  return {
    outcomes,
    messages: buffer.filter((m) => outcomes.get(m.eventId)?.status !== 'retry'),
    requested: buffer.length,
    askedEventIds: [...outcomes].flatMap(([id, o]) => (o.status === 'deferred' && o.reason.startsWith(APPROVAL_DEFER_PREFIX) ? [id] : [])),
  };
}

/**
 * Wrap a runner handler so each run ends in one recorded outcome:
 *   ask    — the handler deferred an event it still held for an approval (messages are still queued);
 *   send   — otherwise, at least one message was queued;
 *   silent — otherwise. This is the default: a handler that sends nothing is silent.
 * Put it outside withApprovals: withOutbox({ db }, withApprovals({ … }, handler)).
 * If the commit fails, this throws and the runner retries the batch.
 */
export function withOutbox<A extends unknown[]>(
  opts: { db: (...args: A) => D1Database },
  inner: OutboxHandler<A>,
): (events: AgentEvent[], ctx: RunContext, ...args: A) => Promise<Record<string, RunOutcome>> {
  return async (events, ctx, ...args) => {
    const db = opts.db(...args);
    const principal = normalizePrincipal(ctx.principal);
    // Best effort: a failed record must not replace the original error. If a
    // commit succeeded but its response was lost, its row is kept.
    const recordError = async (error: unknown, requested: number) => {
      try {
        await db.prepare(
          `INSERT INTO agent_runs (run_id, principal, outcome, events, requested, messages, error, created_at)
           VALUES (?, ?, 'silent', ?, ?, 0, ?, ?) ON CONFLICT (run_id) DO NOTHING`,
        ).bind(ctx.runId, principal, events.length, requested, errorText(error), new Date().toISOString()).run();
      } catch { /* the original error matters more */ }
    };
    const buffer: BufferedMessage[] = [];
    let run: Awaited<ReturnType<typeof collectRun>>;
    try {
      run = await collectRun(inner, events, ctx, args, buffer);
    } catch (error) {
      await recordError(error, buffer.length);
      throw error;
    }

    const now = new Date().toISOString();
    const claims = new Map(events.map((e) => [e.id, e.claimId]));
    const inserts = run.messages.map((m) => db.prepare(
      `INSERT INTO agent_outbox (id, principal, run_id, event_id, channel, recipient, subject, body, priority, max_attempts, send_after, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM agent_events WHERE id = ? AND principal = ? AND status = 'claimed' AND claim_id = ?)
          AND NOT EXISTS (SELECT 1 FROM agent_outbox WHERE principal = ? AND event_id = ? AND run_id <> ?)`,
    ).bind(
      crypto.randomUUID(), principal, ctx.runId, m.eventId, m.channel, m.recipient, m.subject, m.body, m.priority,
      m.maxAttempts, m.sendAfter ? m.sendAfter.toISOString() : now, now, now,
      m.eventId, principal, claims.get(m.eventId) ?? null,
      principal, m.eventId, ctx.runId,
    ));
    // Counted in SQL, after the guarded inserts, so it records what was really queued.
    const record = db.prepare(
      `INSERT INTO agent_runs (run_id, principal, outcome, events, requested, messages, created_at)
       SELECT ?, ?, CASE
                WHEN EXISTS (SELECT 1 FROM agent_events WHERE principal = ? AND status = 'claimed' AND claim_id = ?
                               AND id IN (SELECT value FROM json_each(?))) THEN 'ask'
                WHEN n > 0 THEN 'send' ELSE 'silent' END, ?, ?, n, ?
         FROM (SELECT COUNT(*) AS n FROM agent_outbox WHERE principal = ? AND run_id = ?
                 AND event_id IN (SELECT value FROM json_each(?)))`,
    ).bind(
      ctx.runId, principal, principal, events[0]?.claimId ?? null, JSON.stringify(run.askedEventIds),
      events.length, run.requested, now,
      principal, ctx.runId, JSON.stringify(events.map((e) => e.id)),
    );
    try {
      await db.batch([...inserts, record]);
    } catch (error) {
      await recordError(error, run.requested);
      throw error;
    }
    return Object.fromEntries(run.outcomes);
  };
}

// ─── Reading ─────────────────────────────────────────────────

const pageSize = (value: number | undefined): number => {
  const n = value ?? 50;
  if (!Number.isFinite(n)) throw new Error('outbox: limit must be a finite number');
  return Math.min(Math.max(1, Math.floor(n)), 500);
};

export async function listOutbox(
  db: D1Database, opts: { principal?: string; status?: OutboxStatus; limit?: number } = {},
): Promise<OutboxMessage[]> {
  const { results } = await db.prepare(
    `SELECT * FROM agent_outbox WHERE principal = ?1 AND (?2 IS NULL OR status = ?2)
      ORDER BY created_at DESC, id LIMIT ?3`,
  ).bind(normalizePrincipal(opts.principal), opts.status ?? null, pageSize(opts.limit)).all<OutboxMessage>();
  return results ?? [];
}

export async function listRuns(
  db: D1Database, opts: { principal?: string; outcome?: RunOutcomeKind; limit?: number } = {},
): Promise<AgentRun[]> {
  const { results } = await db.prepare(
    `SELECT * FROM agent_runs WHERE principal = ?1 AND (?2 IS NULL OR outcome = ?2)
      ORDER BY created_at DESC, run_id LIMIT ?3`,
  ).bind(normalizePrincipal(opts.principal), opts.outcome ?? null, pageSize(opts.limit)).all<AgentRun>();
  return results ?? [];
}

// ─── Dispatching ─────────────────────────────────────────────

/** Throw from a channel's send() when retrying can't help (a bad recipient, a rejected message). */
export class OutboxPermanentError extends Error {
  override name = 'OutboxPermanentError';
}

export interface SendContext {
  /** The same for every attempt at this message. Pass it on to the provider. */
  idempotencyKey: string;
  /** Aborted when sendTimeoutMs runs out. */
  signal: AbortSignal;
}

export type OutboxSender = (message: OutboxMessage, ctx: SendContext) => Promise<void>;

export interface OutboxChannel {
  send: OutboxSender;
  /** Attempts per principal on this channel in any rolling window (up to 24 h). Default 10 per hour. */
  rateLimit?: { max: number; windowMs: number };
  /** Hours (0–23) in an IANA timezone when only high-priority messages go out; start may be later than end (22 → 7). */
  quietHours?: { start: number; end: number; timeZone: string };
  /** Fold two or more ready low-priority messages to one recipient into one message. Default false. */
  digest?: boolean;
}

export interface DispatchOptions {
  channels: Record<string, OutboxChannel>;
  /** Max send attempts per call, 1–500. Default 50. Each makes about four D1 calls (six with digests) plus the send; stay under your plan's per-invocation limits. */
  limit?: number;
  /** Don't start another send after this. Default 60 s. */
  maxDurationMs?: number;
  /** Per send, 1 ms–2 min. Default 30 s. */
  sendTimeoutMs?: number;
  /** Fixed clock, for tests. */
  now?: Date;
}

export interface DispatchSummary {
  sent: number;
  retried: number;
  failed: number;
  /** Low-priority messages folded into digests. */
  folded: number;
  /** Results not recorded because another dispatcher had reclaimed the message. */
  lost: number;
  /** Ready messages on a channel with no configuration. They stay pending. */
  unroutable: Array<{ principal: string; channel: string; count: number }>;
  errors: string[];
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_RATE_LIMIT = { max: 10, windowMs: HOUR_MS };
const MAX_SEND_TIMEOUT_MS = 2 * 60_000;
// Longer than any send, so a live send never loses its lease.
const LEASE_MS = 5 * 60_000;
const MAX_DIGEST_PARTS = 20;

function bounded(value: number | undefined, fallback: number, min: number, max: number, field: string): number {
  const n = value ?? fallback;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max) {
    throw new Error(`outbox: ${field} must be a number from ${min} to ${max}`);
  }
  return Math.floor(n);
}

function validateChannel(name: string, channel: OutboxChannel): void {
  if (!CHANNEL_PATTERN.test(name)) throw new Error(`outbox: channel name "${name}" must match ${CHANNEL_PATTERN.source}`);
  if (typeof channel?.send !== 'function') throw new Error(`outbox: channel ${name} needs a send function`);
  if (channel.rateLimit) {
    bounded(channel.rateLimit.max, 0, 1, 100_000, `${name}.rateLimit.max`);
    bounded(channel.rateLimit.windowMs, 0, 1, DAY_MS, `${name}.rateLimit.windowMs`);
  }
  if (channel.quietHours) {
    const { start, end } = channel.quietHours;
    for (const hour of [start, end]) {
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error(`outbox: ${name}.quietHours needs whole hours from 0 to 23`);
    }
    if (start === end) throw new Error(`outbox: ${name}.quietHours start and end must differ`);
    if (!channel.quietHours.timeZone) throw new Error(`outbox: ${name}.quietHours needs a timeZone`);
    inQuietHours(channel.quietHours, new Date(0)); // throws on an unknown timezone
  }
}

export function inQuietHours(quiet: NonNullable<OutboxChannel['quietHours']>, at: Date): boolean {
  const hour = Number(new Intl.DateTimeFormat('en-US', {
    hour: '2-digit', hourCycle: 'h23', timeZone: quiet.timeZone,
  }).format(at));
  return quiet.start < quiet.end
    ? hour >= quiet.start && hour < quiet.end
    : hour >= quiet.start || hour < quiet.end;
}

/** A low-priority message a digest can still take. Binds: principal, channel, now. */
const FOLDABLE = "principal = ? AND channel = ? AND status = 'pending' AND priority = 'low' AND attempts = 0 AND send_after <= ?";

/**
 * Fold up to MAX_DIGEST_PARTS ready low-priority messages to one recipient into
 * a normal-priority digest. Returns how many were folded. Called before each
 * claim, so the work is bounded by the send limit. claimNext holds back
 * whatever is still waiting to be folded.
 */
async function foldDigest(db: D1Database, principal: string, channel: string, now: string): Promise<number> {
  const next = await db.prepare(
    `SELECT recipient FROM agent_outbox WHERE ${FOLDABLE}
      GROUP BY recipient HAVING COUNT(*) >= 2 ORDER BY MIN(send_after), recipient LIMIT 1`,
  ).bind(principal, channel, now).first<{ recipient: string }>();
  if (!next) return 0;
  const { recipient } = next;
  const digestId = crypto.randomUUID();
  // Both or neither. The digest's text is built from the rows this batch
  // marked, so a concurrent fold can't put a message in two digests. The
  // count is checked again here, since another dispatcher may have just run.
  // One more than a full digest is split so that no message is left alone.
  const [marked] = await db.batch([
    db.prepare(
      `UPDATE agent_outbox SET status = 'folded', digest_id = ?, updated_at = ?
        WHERE id IN (
                SELECT id FROM agent_outbox
                 WHERE ${FOLDABLE} AND recipient = ?
                   AND (SELECT COUNT(*) FROM agent_outbox WHERE ${FOLDABLE} AND recipient = ?) >= 2
                 ORDER BY send_after, id
                 LIMIT (SELECT CASE COUNT(*) WHEN ${MAX_DIGEST_PARTS + 1} THEN ${MAX_DIGEST_PARTS - 1} ELSE ${MAX_DIGEST_PARTS} END
                          FROM agent_outbox WHERE ${FOLDABLE} AND recipient = ?))`,
    ).bind(
      digestId, now, principal, channel, now, recipient,
      principal, channel, now, recipient, principal, channel, now, recipient,
    ),
    db.prepare(
      `INSERT INTO agent_outbox (id, principal, channel, recipient, subject, body, priority, max_attempts, send_after, created_at, updated_at)
       SELECT ?, ?, ?, ?, COUNT(*) || ' updates', group_concat(part, char(10) || char(10) || '---' || char(10) || char(10)),
              'normal', MAX(max_attempts), ?, ?, ?
         FROM (SELECT CASE WHEN subject IS NULL THEN body ELSE subject || char(10) || body END AS part, max_attempts, digest_id
                 FROM agent_outbox WHERE digest_id = ? ORDER BY send_after, id)
        GROUP BY digest_id`,
    ).bind(digestId, principal, channel, recipient, now, now, now, digestId),
  ]);
  return changes(marked);
}

/**
 * Claim the next message for one principal and channel, or null when none can
 * go out or the rate limit is reached. On a digest channel, a message that
 * could be folded with another is never claimed, even if folding failed or
 * the other message arrived after the fold.
 */
async function claimNext(
  db: D1Database, principal: string, channel: string, config: OutboxChannel, at: Date,
): Promise<OutboxMessage | null> {
  const now = at.toISOString();
  const { max, windowMs } = config.rateLimit ?? DEFAULT_RATE_LIMIT;
  const quiet = config.quietHours && inQuietHours(config.quietHours, at) ? 1 : 0;
  const claimId = crypto.randomUUID();
  const [claimed] = await db.batch([
    db.prepare(
      `UPDATE agent_outbox
          SET status = 'sending', claim_id = ?, lease_until = ?, attempts = attempts + 1, updated_at = ?
        WHERE id = (
                SELECT id FROM agent_outbox AS m
                 WHERE principal = ? AND channel = ? AND attempts < max_attempts
                   AND ((status = 'pending' AND send_after <= ?) OR (status = 'sending' AND lease_until <= ?))
                   AND (? = 0 OR priority = 'high')
                   AND (? = 0 OR priority <> 'low' OR attempts > 0 OR NOT EXISTS (
                         SELECT 1 FROM agent_outbox WHERE ${FOLDABLE} AND recipient = m.recipient AND id <> m.id))
                 ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, send_after, id
                 LIMIT 1)
          AND (SELECT COUNT(*) FROM agent_outbox_attempts
                WHERE principal = ? AND channel = ? AND attempted_at > ?) < ?`,
    ).bind(
      claimId, new Date(at.getTime() + LEASE_MS).toISOString(), now,
      principal, channel, now, now, quiet, config.digest ? 1 : 0, principal, channel, now,
      principal, channel, new Date(at.getTime() - windowMs).toISOString(), Math.floor(max),
    ),
    db.prepare(
      `INSERT INTO agent_outbox_attempts (id, message_id, principal, channel, attempted_at)
       SELECT claim_id, id, principal, channel, ? FROM agent_outbox WHERE principal = ? AND channel = ? AND status = 'sending' AND claim_id = ?`,
    ).bind(now, principal, channel, claimId),
  ]);
  if (!changes(claimed)) return null;
  return db.prepare(
    "SELECT * FROM agent_outbox WHERE principal = ? AND channel = ? AND status = 'sending' AND claim_id = ?",
  ).bind(principal, channel, claimId).first<OutboxMessage>();
}

/** Fail a message for good and tell the operator through the agenda, both or neither. */
async function failMessage(db: D1Database, message: OutboxMessage, error: string, now: string): Promise<boolean> {
  // The agenda item goes first, while the claim is still checkable, so a lost
  // claim or a second sweep writes none. The agenda reaches prompts, so it
  // carries no recipient, body or provider text.
  const [, failed] = await db.batch([
    db.prepare(
      `INSERT INTO agent_agenda (item, context, priority)
       SELECT ?, ?, 'high'
        WHERE EXISTS (SELECT 1 FROM agent_outbox WHERE id = ? AND status = 'sending' AND claim_id = ?)`,
    ).bind(
      `${OUTBOX_FAILED_AGENDA_PREFIX} A ${message.channel} message was not confirmed as delivered (outbox ${message.id})`,
      JSON.stringify({ outbox_id: message.id, principal: message.principal, channel: message.channel }),
      message.id, message.claim_id,
    ),
    db.prepare(
      `UPDATE agent_outbox SET status = 'failed', error = ?, updated_at = ?
        WHERE id = ? AND status = 'sending' AND claim_id = ?`,
    ).bind(error, now, message.id, message.claim_id),
  ]);
  return changes(failed) > 0;
}

async function sendWithTimeout(send: OutboxSender, message: OutboxMessage, timeoutMs: number): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => send(message, { idempotencyKey: message.id, signal: controller.signal })),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`send timed out after ${timeoutMs} ms; it may still have been delivered`);
          reject(error);
          controller.abort(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Send what's ready. Takes one message per principal and channel in turn, so
 * one busy queue can't starve the others. A failed attempt is retried after
 * 1, 2, 4… minutes (at most 1 h). Out of attempts, or on an
 * OutboxPermanentError, the message becomes 'failed' and an agenda item says so.
 */
export async function dispatchOutbox(db: D1Database, options: DispatchOptions): Promise<DispatchSummary> {
  const channels = new Map(Object.entries(options.channels));
  for (const [name, channel] of channels) validateChannel(name, channel);
  const limit = bounded(options.limit, 50, 1, 500, 'limit');
  const maxDurationMs = bounded(options.maxDurationMs, 60_000, 0, DAY_MS, 'maxDurationMs');
  const sendTimeoutMs = bounded(options.sendTimeoutMs, 30_000, 1, MAX_SEND_TIMEOUT_MS, 'sendTimeoutMs');
  const clock = () => options.now ?? new Date();
  const stopAt = Date.now() + maxDurationMs;
  const summary: DispatchSummary = { sent: 0, retried: 0, failed: 0, folded: 0, lost: 0, unroutable: [], errors: [] };
  const start = clock().toISOString();

  // A dispatcher died on the last attempt: whether it was delivered is unknown.
  const lapsed = await db.prepare(
    "SELECT * FROM agent_outbox WHERE status = 'sending' AND lease_until <= ? AND attempts >= max_attempts LIMIT 100",
  ).bind(start).all<OutboxMessage>();
  for (const message of lapsed.results ?? []) {
    try {
      if (await failMessage(db, message, 'the last send attempt was interrupted; delivery unknown', start)) summary.failed++;
    } catch (error) {
      summary.errors.push(`${message.id}: ${errorText(error)}`);
    }
  }
  // Keeps every attempt any rate-limit window (at most 24 h) can still count.
  await db.prepare('DELETE FROM agent_outbox_attempts WHERE attempted_at < ?')
    .bind(new Date(clock().getTime() - 2 * DAY_MS).toISOString()).run();

  const ready = await db.prepare(
    `SELECT principal, channel, COUNT(*) AS n FROM agent_outbox
      WHERE attempts < max_attempts
        AND ((status = 'pending' AND send_after <= ?) OR (status = 'sending' AND lease_until <= ?))
      GROUP BY principal, channel ORDER BY MIN(send_after)`,
  ).bind(start, start).all<{ principal: string; channel: string; n: number }>();

  let queues: Array<{ principal: string; channel: string; config: OutboxChannel }> = [];
  for (const { principal, channel, n } of ready.results ?? []) {
    const config = channels.get(channel);
    if (!config) {
      summary.unroutable.push({ principal, channel, count: Number(n) });
      continue;
    }
    queues.push({ principal, channel, config });
  }

  let attempts = 0;
  while (queues.length > 0) {
    const next: typeof queues = [];
    for (const queue of queues) {
      if (attempts >= limit || Date.now() >= stopAt) return summary;
      // One time for both, so the claim sees nothing as due, and no quiet hours
      // as over, that the fold didn't.
      const claimAt = clock();
      if (queue.config.digest && !(queue.config.quietHours && inQuietHours(queue.config.quietHours, claimAt))) {
        try {
          summary.folded += await foldDigest(db, queue.principal, queue.channel, claimAt.toISOString());
        } catch (error) {
          summary.errors.push(`digest ${queue.principal}/${queue.channel}: ${errorText(error)}`);
        }
      }
      let message: OutboxMessage | null;
      try {
        message = await claimNext(db, queue.principal, queue.channel, queue.config, claimAt);
      } catch (error) {
        summary.errors.push(`claim ${queue.principal}/${queue.channel}: ${errorText(error)}`);
        continue;
      }
      if (!message) continue;
      attempts++;
      next.push(queue);

      let failure: unknown;
      let delivered = false;
      try {
        await sendWithTimeout(queue.config.send, message, sendTimeoutMs);
        delivered = true;
      } catch (error) {
        failure = error;
      }

      const at = clock();
      const now = at.toISOString();
      try {
        if (delivered) {
          const result = await db.prepare(
            `UPDATE agent_outbox SET status = 'sent', sent_at = ?, error = NULL, updated_at = ?
              WHERE id = ? AND status = 'sending' AND claim_id = ?`,
          ).bind(now, now, message.id, message.claim_id).run();
          if (changes(result)) summary.sent++; else summary.lost++;
        } else if (failure instanceof OutboxPermanentError || message.attempts >= message.max_attempts) {
          if (await failMessage(db, message, errorText(failure), now)) summary.failed++; else summary.lost++;
        } else {
          const delay = Math.min(60_000 * 2 ** (message.attempts - 1), HOUR_MS);
          const result = await db.prepare(
            `UPDATE agent_outbox SET status = 'pending', send_after = ?, error = ?, updated_at = ?
              WHERE id = ? AND status = 'sending' AND claim_id = ?`,
          ).bind(new Date(at.getTime() + delay).toISOString(), errorText(failure), now, message.id, message.claim_id).run();
          if (changes(result)) summary.retried++; else summary.lost++;
        }
      } catch (error) {
        // The message stays 'sending' and is picked up again once its lease lapses.
        summary.errors.push(`settle ${message.id}: ${errorText(error)}`);
      }
    }
    queues = next;
  }
  return summary;
}

/**
 * A scheduled task (createAegisApp({ scheduledTasks })) that dispatches every
 * tick. Throws when a message failed for good, had no channel, or hit a
 * database error, so the problem shows up in task_runs.
 */
export function createOutboxDispatchTask<TEnv extends EdgeEnv = EdgeEnv>(
  opts: Omit<DispatchOptions, 'channels' | 'now'> & { name?: string; channels: (env: TEnv) => Record<string, OutboxChannel> },
): { name: string; phase: 'heartbeat'; run: (env: TEnv) => Promise<void> } {
  const { name, channels, ...rest } = opts;
  return {
    name: name ?? 'agent-outbox',
    phase: 'heartbeat',
    run: async (env) => {
      const summary = await dispatchOutbox(env.db, { ...rest, channels: channels(env) });
      const problems: string[] = [];
      if (summary.failed > 0) problems.push(`${summary.failed} message(s) failed`);
      for (const { channel, count } of summary.unroutable) problems.push(`${count} message(s) on unconfigured channel ${channel}`);
      problems.push(...summary.errors.slice(0, 3));
      if (problems.length > 0) throw new Error(`agent-outbox: ${problems.join('; ')}`);
    },
  };
}
