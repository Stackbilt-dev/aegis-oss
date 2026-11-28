// Timers for the always-on run model (#100, step 4).
//
// A timer is a row that, when due, becomes an agent_events row: the scheduler
// never starts work itself, it only inserts into the inbox, and the runner
// takes it from there. A one-shot timer (rrule null) fires once, e.g. a
// follow-up the agent set for itself ("re-check this PR at 14:00"). A
// recurring timer moves to its next occurrence after each fire.
//
// Exactly-once per occurrence: each fire is enqueued with
// sourceId = "<timer id>@<due_at>", and agent_events dedups on
// (principal, source, source_id). A scheduler that crashes after enqueueing,
// or two schedulers that pick up the same timer, insert one event between
// them. The timer row then advances with a compare-and-set on due_at.
//
// Nothing in core fires timers on its own. Add createTimerSchedulerTask() to
// createAegisApp({ scheduledTasks }) or call fireDueTimers() from your
// runner's handler, so consumers that don't opt in see no change.

import { DEFAULT_MAX_ATTEMPTS, normalizePrincipal } from './events.js';
import type { EdgeEnv } from './dispatch.js';

export type TimerCreator = 'system' | 'agent' | 'operator';
export type TimerStatus = 'active' | 'done' | 'cancelled';

export interface AgentTimer {
  id: string;
  principal: string;
  due_at: string;
  rrule: string | null;
  event_kind: string;
  event_payload: string;
  created_by: TimerCreator;
  status: TimerStatus;
  fire_count: number;
  last_fired_at: string | null;
  note: string | null;
  ref: string | null;
  created_at: string;
}

export interface CreateTimerInput {
  dueAt: Date;
  /** Recurrence, e.g. "FREQ=DAILY" or "FREQ=HOURLY;INTERVAL=6". Null or omitted = one-shot. */
  rrule?: string | null;
  /** agent_events.kind of each fire. Defaults to 'timer'. */
  eventKind?: string;
  /** Payload of each fired event, merged under { timer: { id, due_at, note, ref } }. */
  eventPayload?: unknown;
  createdBy: TimerCreator;
  principal?: string;
  note?: string | null;
  ref?: string | null;
}

/** Active timers one principal may hold per creator. Agents get a tight cap. */
export const DEFAULT_TIMER_CAPS: Record<TimerCreator, number> = { agent: 20, operator: 200, system: 500 };
export const MAX_TIMER_PAYLOAD_BYTES = 16 * 1024;
const MAX_NOTE_CHARS = 2000;
const MAX_REF_CHARS = 500;

// ─── Recurrence ──────────────────────────────────────────────

/**
 * A deliberately small RRULE subset: FREQ=MINUTELY|HOURLY|DAILY|WEEKLY with an
 * optional INTERVAL (1–1000). Occurrences are due_at + k * period. MINUTELY
 * needs INTERVAL >= 5 so a timer can't flood the inbox.
 */
const PERIOD_MS = { MINUTELY: 60_000, HOURLY: 3_600_000, DAILY: 86_400_000, WEEKLY: 604_800_000 } as const;
export const MIN_RECURRENCE_MS = 5 * 60_000;

export function parseRrule(rrule: string): { freq: keyof typeof PERIOD_MS; interval: number; periodMs: number } {
  const parts = new Map<string, string>();
  for (const part of rrule.trim().split(';')) {
    if (!part) continue;
    const [key, value, extra] = part.split('=');
    if (!key || value === undefined || extra !== undefined) throw new Error(`timer: bad rrule part "${part}"`);
    const k = key.trim().toUpperCase();
    if (parts.has(k)) throw new Error(`timer: rrule repeats ${k}`);
    parts.set(k, value.trim().toUpperCase());
  }
  for (const key of parts.keys()) {
    if (key !== 'FREQ' && key !== 'INTERVAL') throw new Error(`timer: unsupported rrule part ${key} (only FREQ and INTERVAL)`);
  }
  const freq = parts.get('FREQ');
  if (!freq || !(freq in PERIOD_MS)) throw new Error('timer: rrule needs FREQ=MINUTELY|HOURLY|DAILY|WEEKLY');
  const rawInterval = parts.get('INTERVAL') ?? '1';
  if (!/^\d{1,4}$/.test(rawInterval)) throw new Error('timer: INTERVAL must be an integer from 1 to 1000');
  const interval = Number(rawInterval);
  if (interval < 1 || interval > 1000) throw new Error('timer: INTERVAL must be an integer from 1 to 1000');
  const periodMs = PERIOD_MS[freq as keyof typeof PERIOD_MS] * interval;
  if (periodMs < MIN_RECURRENCE_MS) throw new Error('timer: recurrence must be at least 5 minutes');
  return { freq: freq as keyof typeof PERIOD_MS, interval, periodMs };
}

/** The first occurrence strictly after `after`, keeping due_at's phase. Missed occurrences are skipped, not replayed. */
export function nextOccurrence(rrule: string, dueAt: Date, after: Date): Date {
  const { periodMs } = parseRrule(rrule);
  const base = dueAt.getTime();
  const steps = Math.max(1, Math.floor((after.getTime() - base) / periodMs) + 1);
  return new Date(base + steps * periodMs);
}

// ─── CRUD ────────────────────────────────────────────────────

// due_at is compared as ISO text, which sorts correctly only for years
// 1970–9999 (later years serialise as "+010000-…" and would look due at once).
const MIN_DUE_MS = Date.UTC(1970, 0, 1);
const MAX_DUE_MS = Date.UTC(9999, 11, 31, 23, 59, 59);

function validDate(value: unknown, name: string): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new Error(`timer: ${name} must be a valid Date`);
  if (value.getTime() < MIN_DUE_MS || value.getTime() > MAX_DUE_MS) throw new Error(`timer: ${name} must be between 1970 and 9999`);
  return value;
}

function optionalText(value: unknown, name: string, max: number): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') throw new Error(`timer: ${name} must be a string`);
  return value.slice(0, max);
}

export async function createTimer(
  db: D1Database,
  input: CreateTimerInput,
  opts: { now?: Date; caps?: Partial<Record<TimerCreator, number>> } = {},
): Promise<{ id: string; dueAt: string }> {
  const now = opts.now ?? new Date();
  const principal = normalizePrincipal(input.principal);
  const dueAt = validDate(input.dueAt, 'dueAt');
  if (!(input.createdBy in DEFAULT_TIMER_CAPS)) throw new Error('timer: createdBy must be system, agent or operator');
  const rrule = input.rrule == null || input.rrule === '' ? null : input.rrule.trim();
  if (rrule) parseRrule(rrule);
  const eventKind = (input.eventKind ?? 'timer').trim();
  if (!eventKind || eventKind.length > 100) throw new Error('timer: eventKind must be 1–100 characters');
  const payload = JSON.stringify(input.eventPayload === undefined ? {} : input.eventPayload);
  if (typeof payload !== 'string') throw new Error('timer: eventPayload is not JSON-serialisable');
  if (new TextEncoder().encode(payload).length > MAX_TIMER_PAYLOAD_BYTES) {
    throw new Error(`timer: eventPayload exceeds ${MAX_TIMER_PAYLOAD_BYTES} bytes`);
  }
  const note = optionalText(input.note, 'note', MAX_NOTE_CHARS);
  const ref = optionalText(input.ref, 'ref', MAX_REF_CHARS);

  const cap = opts.caps?.[input.createdBy] ?? DEFAULT_TIMER_CAPS[input.createdBy];
  const id = crypto.randomUUID();
  // The cap check and the insert are one statement, so concurrent creates
  // can't both slip under it.
  const inserted = await db.prepare(
    `INSERT INTO agent_timers (id, principal, due_at, rrule, event_kind, event_payload, created_by, note, ref, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM agent_timers WHERE principal = ? AND created_by = ? AND status = 'active') < ?
     RETURNING id`,
  ).bind(
    id, principal, dueAt.toISOString(), rrule, eventKind, payload, input.createdBy, note, ref, now.toISOString(),
    principal, input.createdBy, cap,
  ).first<{ id: string }>();
  if (!inserted) {
    throw new Error(`timer: ${principal} already has ${cap} active ${input.createdBy} timers`);
  }
  return { id, dueAt: dueAt.toISOString() };
}

/** Cancel an active timer. With `principal`, only that principal's timer. Returns false if nothing changed. */
export async function cancelTimer(db: D1Database, id: string, opts: { principal?: string; createdBy?: TimerCreator } = {}): Promise<boolean> {
  const conditions = ["id = ?", "status = 'active'"];
  const binds: unknown[] = [id];
  if (opts.principal !== undefined) { conditions.push('principal = ?'); binds.push(normalizePrincipal(opts.principal)); }
  if (opts.createdBy !== undefined) { conditions.push('created_by = ?'); binds.push(opts.createdBy); }
  const result = await db.prepare(`UPDATE agent_timers SET status = 'cancelled' WHERE ${conditions.join(' AND ')}`)
    .bind(...binds).run();
  return (result.meta?.changes ?? 0) > 0;
}

export async function listTimers(
  db: D1Database,
  opts: { principal?: string; status?: TimerStatus; limit?: number } = {},
): Promise<AgentTimer[]> {
  const principal = normalizePrincipal(opts.principal);
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 50)), 500);
  const { results } = await db.prepare(
    'SELECT * FROM agent_timers WHERE principal = ? AND status = ? ORDER BY due_at ASC LIMIT ?',
  ).bind(principal, opts.status ?? 'active', limit).all<AgentTimer>();
  return results ?? [];
}

// ─── Firing ──────────────────────────────────────────────────

const changes = (result: unknown): number => Number((result as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0);

export interface FiredTimer {
  timerId: string;
  principal: string;
  occurrence: string;
  /** The inbox event this fire inserted, or null when it already existed (a replay after a crash). */
  eventId: string | null;
  duplicate: boolean;
  /** The timer's next due_at, or null when it is done. */
  next: string | null;
}

export interface FireSummary {
  fired: FiredTimer[];
  /** Principals with a new (non-duplicate) event, for notifying their runners. */
  principals: string[];
  errors: Array<{ timerId: string; error: string }>;
}

/**
 * Move every due active timer (up to `limit`, oldest first) into agent_events.
 * This writes only agent_events and agent_timers; it never runs work.
 *
 * Each occurrence is one db.batch() (atomic):
 *   1. insert the event, only if the timer is still active at this occurrence
 *      (so a cancel that lands mid-loop wins), deduped on its sourceId;
 *   2. compare-and-set the timer to its next occurrence, or to done.
 * A second scheduler on the same occurrence changes nothing. A replay after a
 * crash between the two can't happen: the batch commits both or neither.
 */
export async function fireDueTimers(db: D1Database, opts: { now?: Date; limit?: number } = {}): Promise<FireSummary> {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 100)), 500);
  const { results } = await db.prepare(
    "SELECT * FROM agent_timers WHERE status = 'active' AND due_at <= ? ORDER BY due_at ASC LIMIT ?",
  ).bind(nowIso, limit).all<AgentTimer>();

  const summary: FireSummary = { fired: [], principals: [], errors: [] };
  const woke = new Set<string>();
  for (const timer of results ?? []) {
    const occurrence = timer.due_at;
    // Computed before anything is written: a timer whose rule no longer parses
    // is retired, so it can't re-fail every tick and starve the queue.
    let next: string | null = null;
    if (timer.rrule) {
      try {
        next = nextOccurrence(timer.rrule, new Date(occurrence), now).toISOString();
      } catch (error) {
        await db.prepare(
          "UPDATE agent_timers SET status = 'done', last_fired_at = ? WHERE id = ? AND status = 'active' AND due_at = ?",
        ).bind(nowIso, timer.id, occurrence).run().catch(() => {});
        summary.errors.push({ timerId: timer.id, error: `retired: ${error instanceof Error ? error.message : String(error)}` });
        continue;
      }
    }
    try {
      let stored: unknown;
      try { stored = JSON.parse(timer.event_payload); } catch { stored = {}; }
      const payload = JSON.stringify({
        ...(stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : { value: stored }),
        timer: { id: timer.id, due_at: occurrence, note: timer.note, ref: timer.ref, created_by: timer.created_by },
      });
      const eventId = crypto.randomUUID();
      const sourceId = `${timer.id}@${occurrence}`;
      const [inserted, advanced] = await db.batch([
        db.prepare(
          `INSERT INTO agent_events (id, principal, source, source_id, kind, payload, status, attempts, max_attempts, available_at, created_at, updated_at)
           SELECT ?, principal, 'timer', ?, event_kind, ?, 'pending', 0, ?, ?, ?, ?
             FROM agent_timers WHERE id = ? AND status = 'active' AND due_at = ?
           ON CONFLICT (principal, source, source_id) DO NOTHING`,
        ).bind(eventId, sourceId, payload, DEFAULT_MAX_ATTEMPTS, nowIso, nowIso, nowIso, timer.id, occurrence),
        db.prepare(
          `UPDATE agent_timers
              SET due_at = COALESCE(?, due_at), status = CASE WHEN ? IS NULL THEN 'done' ELSE status END,
                  fire_count = fire_count + 1, last_fired_at = ?
            WHERE id = ? AND status = 'active' AND due_at = ?`,
        ).bind(next, next, nowIso, timer.id, occurrence),
      ]);
      // Not advanced: cancelled, or another scheduler already took this occurrence.
      if (!changes(advanced)) continue;
      const isNew = changes(inserted) > 0;
      summary.fired.push({ timerId: timer.id, principal: timer.principal, occurrence, eventId: isNew ? eventId : null, duplicate: !isNew, next });
      if (isNew) woke.add(timer.principal);
    } catch (error) {
      summary.errors.push({ timerId: timer.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  summary.principals = [...woke];
  return summary;
}

/**
 * A scheduled task (createAegisApp({ scheduledTasks })) that fires due timers
 * every hourly tick. Pass `notify` to wake each principal's runner, e.g.
 * (env, p) => notifyRunner(env.AGENT_RUNNER, p). Timers therefore fire up to
 * one scheduler interval late; call fireDueTimers from your runner's alarm
 * for tighter timing.
 */
export function createTimerSchedulerTask<TEnv extends EdgeEnv = EdgeEnv>(opts: {
  name?: string;
  limit?: number;
  notify?: (env: TEnv, principal: string) => Promise<void>;
} = {}): { name: string; phase: 'heartbeat'; run: (env: TEnv) => Promise<void> } {
  return {
    name: opts.name ?? 'agent-timers',
    phase: 'heartbeat',
    run: async (env) => {
      const summary = await fireDueTimers(env.db, { limit: opts.limit });
      if (opts.notify) {
        for (const principal of summary.principals) {
          try { await opts.notify(env, principal); } catch (error) {
            summary.errors.push({ timerId: '-', error: `notify ${principal}: ${error instanceof Error ? error.message : String(error)}` });
          }
        }
      }
      if (summary.errors.length > 0) {
        throw new Error(`agent-timers: ${summary.errors.length} error(s): ${summary.errors.slice(0, 3).map((e) => e.error).join('; ')}`);
      }
    },
  };
}

// ─── Agent tools: set_followup / cancel_followup ─────────────

export const FOLLOWUP_TOOLS = [
  {
    name: 'set_followup',
    description: 'Schedule a follow-up for yourself: at due_at an event arrives in your inbox with the note and ref, and you handle it then. Use for "re-check X later". One-shot. Capped per principal.',
    input_schema: {
      type: 'object' as const,
      properties: {
        due_at: { type: 'string', description: 'When, as an ISO-8601 timestamp with timezone (e.g. 2026-11-28T14:00:00Z). Must be in the future and within 365 days.' },
        note: { type: 'string', description: 'What to do when it fires (max 2000 chars)' },
        ref: { type: 'string', description: 'Optional reference: a URL, issue/PR id, task id' },
      },
      required: ['due_at', 'note'],
    },
  },
  {
    name: 'cancel_followup',
    description: 'Cancel a follow-up you set with set_followup, by its id.',
    input_schema: {
      type: 'object' as const,
      properties: { id: { type: 'string', description: 'The follow-up id set_followup returned' } },
      required: ['id'],
    },
  },
];

const MAX_FOLLOWUP_AHEAD_MS = 365 * 86_400_000;

/**
 * Handle set_followup / cancel_followup for `principal`. Returns null for any
 * other tool name. Agents can only cancel their own (created_by 'agent') timers.
 */
export async function handleFollowupTool(
  db: D1Database,
  name: string,
  input: Record<string, unknown>,
  opts: { principal?: string; now?: Date; cap?: number } = {},
): Promise<string | null> {
  const now = opts.now ?? new Date();
  // Always scoped to one principal: an omitted principal is 'operator', the
  // same default set_followup stores under, never "any principal".
  let principal: string;
  try { principal = normalizePrincipal(opts.principal); } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (name === 'set_followup') {
    const raw = input.due_at;
    if (typeof raw !== 'string' || !/(Z|[+-]\d{2}:?\d{2})$/.test(raw.trim())) {
      return 'Error: due_at must be an ISO-8601 timestamp with a timezone (Z or ±hh:mm).';
    }
    const dueAt = new Date(raw);
    if (Number.isNaN(dueAt.getTime())) return 'Error: due_at is not a valid timestamp.';
    if (dueAt.getTime() <= now.getTime()) return 'Error: due_at must be in the future.';
    if (dueAt.getTime() - now.getTime() > MAX_FOLLOWUP_AHEAD_MS) return 'Error: due_at must be within 365 days.';
    if (typeof input.note !== 'string' || !input.note.trim()) return 'Error: note is required.';
    try {
      const { id } = await createTimer(db, {
        dueAt, createdBy: 'agent', principal, eventKind: 'followup',
        note: input.note, ref: typeof input.ref === 'string' ? input.ref : null,
      }, { now, caps: opts.cap !== undefined ? { agent: opts.cap } : undefined });
      return `Follow-up ${id} set for ${dueAt.toISOString()}.`;
    } catch (error) {
      return `Error: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (name === 'cancel_followup') {
    if (typeof input.id !== 'string' || !input.id) return 'Error: id is required.';
    const cancelled = await cancelTimer(db, input.id, { principal, createdBy: 'agent' });
    return cancelled ? `Follow-up ${input.id} cancelled.` : `Error: no active follow-up ${input.id} of yours.`;
  }
  return null;
}
