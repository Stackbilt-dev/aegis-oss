// #100 step 4: timers. Real schema.sql and migration on node:sqlite.
// Acceptance: a one-shot fires once; an rrule computes the next due time; the
// scheduler only ever inserts into agent_events.

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSqliteD1 } from './helpers/sqlite-d1.js';
import {
  parseRrule, nextOccurrence, createTimer, cancelTimer, listTimers, fireDueTimers,
  createTimerSchedulerTask, handleFollowupTool, FOLLOWUP_TOOLS, DEFAULT_TIMER_CAPS,
} from '../src/kernel/timers.js';
import { claimBatch } from '../src/kernel/events.js';
import type { EdgeEnv } from '../src/kernel/dispatch.js';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const SCHEMA = read('../schema.sql');
const MIGRATION = read('../migrations/0006_agent_timers.sql');
const T0 = new Date('2026-11-27T12:00:00.000Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

const events = (db: ReturnType<typeof createSqliteD1>) =>
  db.raw.prepare('SELECT principal, source, source_id, kind, payload, status FROM agent_events ORDER BY created_at, id').all() as Array<Record<string, string>>;
const timer = (db: ReturnType<typeof createSqliteD1>, id: string) =>
  db.raw.prepare('SELECT * FROM agent_timers WHERE id = ?').get(id) as Record<string, unknown>;

describe('rrule subset', () => {
  it('parses FREQ and INTERVAL, and rejects anything else', () => {
    expect(parseRrule('FREQ=DAILY')).toMatchObject({ freq: 'DAILY', interval: 1, periodMs: 86_400_000 });
    expect(parseRrule('freq=hourly;interval=6')).toMatchObject({ freq: 'HOURLY', interval: 6 });
    for (const bad of ['', 'FREQ=YEARLY', 'FREQ=DAILY;BYDAY=MO', 'FREQ=DAILY;INTERVAL=0', 'FREQ=DAILY;INTERVAL=1001',
      'FREQ=DAILY;INTERVAL=2.5', 'FREQ=MINUTELY', 'FREQ=MINUTELY;INTERVAL=4', 'FREQ=DAILY;FREQ=HOURLY', 'FREQ']) {
      expect(() => parseRrule(bad), bad).toThrow();
    }
    expect(parseRrule('FREQ=MINUTELY;INTERVAL=5').periodMs).toBe(300_000);
  });

  it('next occurrence keeps the phase and skips missed occurrences', () => {
    const due = new Date('2026-11-27T09:00:00Z');
    expect(nextOccurrence('FREQ=DAILY', due, due).toISOString()).toBe('2026-11-28T09:00:00.000Z');
    // Fired three and a half days late: next is the first occurrence after now, not a replay.
    expect(nextOccurrence('FREQ=DAILY', due, new Date('2026-11-30T21:00:00Z')).toISOString()).toBe('2026-12-01T09:00:00.000Z');
    expect(nextOccurrence('FREQ=HOURLY;INTERVAL=6', due, new Date('2026-11-27T10:00:00Z')).toISOString()).toBe('2026-11-27T15:00:00.000Z');
  });
});

describe('schema and migration', () => {
  it('migration 0006 creates the same table as schema.sql and is re-runnable', () => {
    const cols = (sql: string) => createSqliteD1(sql).raw.prepare("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('agent_timers')").all();
    const m = createSqliteD1('');
    m.raw.exec(MIGRATION); m.raw.exec(MIGRATION);
    expect(cols(MIGRATION)).toEqual(cols(SCHEMA));
  });
});

describe('firing', () => {
  it('a one-shot fires once, then is done; firing again (or twice concurrently) adds nothing', async () => {
    const db = createSqliteD1(SCHEMA);
    const { id } = await createTimer(db, { dueAt: at(10), createdBy: 'agent', eventKind: 'followup', note: 'recheck PR', ref: 'pr#5', eventPayload: { a: 1 } }, { now: T0 });

    expect((await fireDueTimers(db, { now: at(5) })).fired).toHaveLength(0); // not due yet
    const first = await fireDueTimers(db, { now: at(11) });
    expect(first.fired).toHaveLength(1);
    expect(first.principals).toEqual(['operator']);
    expect(first.fired[0].next).toBeNull();
    expect(timer(db, id)).toMatchObject({ status: 'done', fire_count: 1 });

    const evs = events(db);
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ principal: 'operator', source: 'timer', source_id: `${id}@${at(10).toISOString()}`, kind: 'followup', status: 'pending' });
    expect(JSON.parse(evs[0].payload)).toMatchObject({ a: 1, timer: { id, note: 'recheck PR', ref: 'pr#5', created_by: 'agent' } });

    expect((await fireDueTimers(db, { now: at(60) })).fired).toHaveLength(0);
    expect(events(db)).toHaveLength(1);

    // The runner can claim it.
    const batch = await claimBatch(db, { now: at(61) });
    expect(batch.events.map((e) => e.kind)).toEqual(['followup']);
  });

  it('a crash after enqueue (timer row not advanced) does not fire the occurrence twice', async () => {
    const db = createSqliteD1(SCHEMA);
    const { id } = await createTimer(db, { dueAt: at(1), createdBy: 'system' }, { now: T0 });
    await fireDueTimers(db, { now: at(2) });
    // Simulate the crash: put the row back as if the UPDATE never ran.
    db.raw.prepare("UPDATE agent_timers SET status = 'active', fire_count = 0 WHERE id = ?").run(id);
    const again = await fireDueTimers(db, { now: at(3) });
    expect(again.fired[0].duplicate).toBe(true);
    expect(again.principals).toEqual([]); // nothing new to wake a runner for
    expect(events(db)).toHaveLength(1);
    expect(timer(db, id).status).toBe('done');
  });

  it('a recurring timer advances to its next occurrence each fire', async () => {
    const db = createSqliteD1(SCHEMA);
    const { id } = await createTimer(db, { dueAt: at(0), rrule: 'FREQ=HOURLY', createdBy: 'operator', eventKind: 'digest' }, { now: T0 });
    await fireDueTimers(db, { now: at(1) });
    expect(timer(db, id)).toMatchObject({ status: 'active', due_at: at(60).toISOString(), fire_count: 1 });
    // Missed three hours: one fire, then the next future occurrence.
    await fireDueTimers(db, { now: at(60 * 4 + 5) });
    expect(timer(db, id)).toMatchObject({ status: 'active', due_at: at(60 * 5).toISOString(), fire_count: 2 });
    expect(events(db).map((e) => e.source_id)).toEqual([`${id}@${at(0).toISOString()}`, `${id}@${at(60).toISOString()}`]);
  });

  it('the scheduler only ever writes agent_events and agent_timers', async () => {
    const db = createSqliteD1(SCHEMA);
    await createTimer(db, { dueAt: at(1), createdBy: 'agent' }, { now: T0 });
    await createTimer(db, { dueAt: at(1), rrule: 'FREQ=DAILY', createdBy: 'system' }, { now: T0 });
    const tables = (db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((t) => t.name);
    const snapshot = () => Object.fromEntries(tables.map((t) => [t, JSON.stringify(db.raw.prepare(`SELECT * FROM "${t}"`).all())]));
    const before = snapshot();
    await fireDueTimers(db, { now: at(2) });
    const after = snapshot();
    const changed = tables.filter((t) => before[t] !== after[t]).sort();
    expect(changed).toEqual(['agent_events', 'agent_timers']);
  });

  it('a cancel that lands while the scheduler is mid-batch wins: no event', async () => {
    const db = createSqliteD1(SCHEMA);
    const a = await createTimer(db, { dueAt: at(1), createdBy: 'agent' }, { now: T0 });
    const b = await createTimer(db, { dueAt: at(2), createdBy: 'agent' }, { now: T0 });
    // Cancel b right after a's batch commits, i.e. after the SELECT read b as active.
    const wrapped = Object.create(db) as D1Database;
    let calls = 0;
    (wrapped as any).batch = async (s: never) => {
      const r = await db.batch(s);
      if (++calls === 1) expect(await cancelTimer(db, b.id)).toBe(true);
      return r;
    };
    const summary = await fireDueTimers(wrapped, { now: at(5) });
    expect(summary.fired.map((f) => f.timerId)).toEqual([a.id]);
    expect(events(db).map((e) => e.source_id)).toEqual([`${a.id}@${at(1).toISOString()}`]);
    expect(timer(db, b.id).status).toBe('cancelled');
  });

  it('retires a recurring timer whose rule no longer parses, instead of re-failing every tick', async () => {
    const db = createSqliteD1(SCHEMA);
    const { id } = await createTimer(db, { dueAt: at(1), rrule: 'FREQ=HOURLY', createdBy: 'system' }, { now: T0 });
    db.raw.prepare("UPDATE agent_timers SET rrule = 'FREQ=MINUTELY' WHERE id = ?").run(id);
    const summary = await fireDueTimers(db, { now: at(2) });
    expect(summary.errors[0].error).toMatch(/^retired:/);
    expect(timer(db, id).status).toBe('done');
    expect(events(db)).toHaveLength(0);
    expect((await fireDueTimers(db, { now: at(3) })).errors).toHaveLength(0);
  });

  it('cancelled timers never fire', async () => {
    const db = createSqliteD1(SCHEMA);
    const { id } = await createTimer(db, { dueAt: at(1), createdBy: 'operator' }, { now: T0 });
    expect(await cancelTimer(db, id)).toBe(true);
    expect(await cancelTimer(db, id)).toBe(false);
    expect((await fireDueTimers(db, { now: at(5) })).fired).toHaveLength(0);
    expect(events(db)).toHaveLength(0);
  });
});

describe('creation limits', () => {
  it('caps active timers per principal and creator, atomically', async () => {
    const db = createSqliteD1(SCHEMA);
    for (let i = 0; i < 3; i++) await createTimer(db, { dueAt: at(10), createdBy: 'agent' }, { now: T0, caps: { agent: 3 } });
    await expect(createTimer(db, { dueAt: at(10), createdBy: 'agent' }, { now: T0, caps: { agent: 3 } })).rejects.toThrow(/already has 3 active agent timers/);
    // Another principal, or another creator, has its own budget.
    await createTimer(db, { dueAt: at(10), createdBy: 'agent', principal: 'other' }, { now: T0, caps: { agent: 3 } });
    await createTimer(db, { dueAt: at(10), createdBy: 'operator' }, { now: T0, caps: { agent: 3 } });
    // Cancelling frees a slot.
    const [first] = await listTimers(db);
    await cancelTimer(db, first.id);
    await createTimer(db, { dueAt: at(10), createdBy: 'agent' }, { now: T0, caps: { agent: 3 } });
    expect(DEFAULT_TIMER_CAPS.agent).toBe(20);
  });

  it('validates inputs before writing', async () => {
    const db = createSqliteD1(SCHEMA);
    await expect(createTimer(db, { dueAt: new Date('nope'), createdBy: 'agent' })).rejects.toThrow(/dueAt/);
    await expect(createTimer(db, { dueAt: new Date('+010000-01-01T00:00:00Z'), createdBy: 'operator' })).rejects.toThrow(/1970 and 9999/);
    await expect(createTimer(db, { dueAt: at(1), createdBy: 'bot' as never })).rejects.toThrow(/createdBy/);
    await expect(createTimer(db, { dueAt: at(1), createdBy: 'agent', rrule: 'FREQ=YEARLY' })).rejects.toThrow(/FREQ/);
    await expect(createTimer(db, { dueAt: at(1), createdBy: 'agent', principal: 'bad principal!' })).rejects.toThrow(/principal/);
    await expect(createTimer(db, { dueAt: at(1), createdBy: 'agent', eventPayload: 'x'.repeat(20_000) })).rejects.toThrow(/exceeds/);
    expect(db.raw.prepare('SELECT COUNT(*) AS n FROM agent_timers').get()).toEqual({ n: 0 });
  });
});

describe('scheduler task', () => {
  it('fires due timers and notifies each woken principal once', async () => {
    const db = createSqliteD1(SCHEMA);
    await createTimer(db, { dueAt: new Date(Date.now() - 60_000), createdBy: 'agent', principal: 'a' });
    await createTimer(db, { dueAt: new Date(Date.now() - 60_000), createdBy: 'agent', principal: 'a' });
    await createTimer(db, { dueAt: new Date(Date.now() - 60_000), createdBy: 'agent', principal: 'b' });
    const notify = vi.fn(async () => {});
    const task = createTimerSchedulerTask({ notify });
    expect(task).toMatchObject({ name: 'agent-timers', phase: 'heartbeat' });
    await task.run({ db } as unknown as EdgeEnv);
    expect(notify.mock.calls.map((c) => c[1]).sort()).toEqual(['a', 'b']);
    expect(events(db)).toHaveLength(3);
  });

  it('reports a notify failure as a task error after firing everything', async () => {
    const db = createSqliteD1(SCHEMA);
    await createTimer(db, { dueAt: new Date(Date.now() - 60_000), createdBy: 'agent' });
    const task = createTimerSchedulerTask({ notify: async () => { throw new Error('runner down'); } });
    await expect(task.run({ db } as unknown as EdgeEnv)).rejects.toThrow(/runner down/);
    expect(events(db)).toHaveLength(1);
  });
});

describe('set_followup / cancel_followup', () => {
  it('declares both tools', () => {
    expect(FOLLOWUP_TOOLS.map((t) => t.name)).toEqual(['set_followup', 'cancel_followup']);
  });

  it('sets a one-shot agent follow-up and cancels only the caller\'s own', async () => {
    const db = createSqliteD1(SCHEMA);
    const out = await handleFollowupTool(db, 'set_followup', { due_at: '2026-11-27T14:00:00Z', note: 'recheck', ref: 'pr#9' }, { now: T0, principal: 'operator' });
    const id = /Follow-up (\S+) set/.exec(out!)![1];
    expect(timer(db, id)).toMatchObject({ created_by: 'agent', event_kind: 'followup', rrule: null, note: 'recheck', ref: 'pr#9', due_at: '2026-11-27T14:00:00.000Z' });

    expect(await handleFollowupTool(db, 'cancel_followup', { id }, { principal: 'someone-else' })).toMatch(/^Error/);
    const op = await createTimer(db, { dueAt: at(30), createdBy: 'operator' }, { now: T0 });
    expect(await handleFollowupTool(db, 'cancel_followup', { id: op.id }, { principal: 'operator' })).toMatch(/^Error/);
    expect(await handleFollowupTool(db, 'cancel_followup', { id }, { principal: 'operator' })).toMatch(/cancelled/);
    expect(await handleFollowupTool(db, 'other_tool', {}, {})).toBeNull();
  });

  it('cancel without a principal is scoped to operator, never to any principal', async () => {
    const db = createSqliteD1(SCHEMA);
    const out = await handleFollowupTool(db, 'set_followup', { due_at: '2026-11-27T14:00:00Z', note: 'n' }, { now: T0, principal: 'victim' });
    const id = /Follow-up (\S+) set/.exec(out!)![1];
    expect(await handleFollowupTool(db, 'cancel_followup', { id }, {})).toMatch(/^Error/);
    expect(timer(db, id).status).toBe('active');
    expect(await handleFollowupTool(db, 'cancel_followup', { id }, { principal: 'bad principal!' })).toMatch(/^Error: .*principal/);
    // And set without a principal stores under operator.
    const own = await handleFollowupTool(db, 'set_followup', { due_at: '2026-11-27T14:00:00Z', note: 'n' }, { now: T0 });
    expect(timer(db, /Follow-up (\S+) set/.exec(own!)![1]).principal).toBe('operator');
  });

  it('rejects bad due_at values and enforces the cap', async () => {
    const db = createSqliteD1(SCHEMA);
    const set = (due_at: unknown, note: unknown = 'n') => handleFollowupTool(db, 'set_followup', { due_at, note }, { now: T0, cap: 1 });
    expect(await set('2026-11-27T14:00:00')).toMatch(/timezone/);          // no timezone
    expect(await set('2026-11-27T11:00:00Z')).toMatch(/future/);
    expect(await set('2028-01-01T00:00:00Z')).toMatch(/365 days/);
    expect(await set('2026-11-27T14:00:00Z', '')).toMatch(/note/);
    expect(await set('2026-11-27T14:00:00Z')).toMatch(/set for/);
    expect(await set('2026-11-27T15:00:00+02:00')).toMatch(/already has 1 active agent timers/);
  });
});
