// #111 review regressions for deferred approvals (#100 step 2): the asking
// event never stays deferred for good, every request ends in one tool_result
// even when its approval event fails for good, and a late real result is kept.

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSqliteD1 } from './helpers/sqlite-d1.js';
import { enqueueEvent, type AgentEvent } from '../src/kernel/events.js';
import { runUntilIdle, type RunContext, type RunOutcome } from '../src/kernel/runner.js';
import { requestApproval, approvalOutcome, decideApproval, expireApprovals, getApproval, withApprovals } from '../src/kernel/approvals.js';

const SCHEMA = readFileSync(fileURLToPath(new URL('../schema.sql', import.meta.url)), 'utf8');
type DB = ReturnType<typeof createSqliteD1>;
const eventStatus = (db: DB, id: string) => (db.raw.prepare('SELECT status FROM agent_events WHERE id = ?').get(id) as { status: string }).status;
const results = (db: DB) =>
  (db.raw.prepare("SELECT payload FROM agent_events WHERE kind = 'tool_result'").all() as Array<{ payload: string }>).map((r) => JSON.parse(r.payload).tool_result);
const makeReady = (db: DB) => db.raw.prepare("UPDATE agent_events SET available_at = '2000-01-01T00:00:00.000Z' WHERE status = 'pending'").run();
const hold = (db: DB, id: string) =>
  db.raw.prepare("UPDATE agent_events SET status = 'claimed', claim_id = 'c', lease_until = '2999-01-01T00:00:00.000Z' WHERE id = ?").run(id);

/** An agent that asks, then crashes the first time (e.g. an LLM error after asking). */
function crashingAgent(db: DB, ttlMs?: number) {
  let crash = true;
  return async (batch: AgentEvent[], ctx: RunContext) => {
    const out: Record<string, RunOutcome> = {};
    for (const event of batch) {
      if (event.kind === 'webhook') {
        const req = await requestApproval(db, { eventId: event.id, principal: ctx.principal, tool: { name: 'merge_pr', input: { pr: 7 } }, summary: 'Merge #7', ttlMs });
        if (crash) { crash = false; throw new Error('LLM call failed after asking'); }
        out[event.id] = approvalOutcome(req);
      } else out[event.id] = { status: 'done' };
    }
    return out;
  };
}

/** An approved request whose asking event is parked, as the runner leaves it. */
async function approved(db: DB, tool = 'merge_pr') {
  const { id: eventId } = await enqueueEvent(db, { source: 'g', sourceId: 'd', kind: 'webhook' });
  hold(db, eventId);
  const req = await requestApproval(db, { eventId, tool: { name: tool }, summary: 's' });
  db.raw.prepare("UPDATE agent_events SET status = 'deferred', defer_reason = ? WHERE id = ?").run(`awaiting approval ${req.token}`, eventId);
  await decideApproval(db, req.token, { decision: 'approve' });
  return req.token;
}

describe('the asking event never stays deferred for good', () => {
  it('a retry that asks again after the approval ran is closed', async () => {
    const db = createSqliteD1(SCHEMA);
    const merge = vi.fn(async () => 'merged');
    const handler = withApprovals({ db: () => db, tools: { merge_pr: merge } }, crashingAgent(db));
    const { id: eventId } = await enqueueEvent(db, { source: 'github', sourceId: 'd1', kind: 'webhook' });
    await runUntilIdle(db, handler); // asks, then throws: the event goes to retry backoff
    const token = (db.raw.prepare('SELECT id FROM agent_approvals').get() as { id: string }).id;
    await decideApproval(db, token, { decision: 'approve' });
    await runUntilIdle(db, handler); // the call runs; its tool_result is handled
    makeReady(db);
    await runUntilIdle(db, handler); // the asking event is retried and asks again
    expect(merge).toHaveBeenCalledTimes(1);
    expect((await getApproval(db, token))?.status).toBe('executed');
    expect(eventStatus(db, eventId)).toBe('done');
  });

  it('the same after expiry', async () => {
    const db = createSqliteD1(SCHEMA);
    const handler = withApprovals({ db: () => db, tools: {} }, crashingAgent(db, 60_000));
    const { id: eventId } = await enqueueEvent(db, { source: 'g', sourceId: 'd', kind: 'webhook' });
    await runUntilIdle(db, handler);
    await expireApprovals(db, { now: new Date(Date.now() + 120_000) });
    await runUntilIdle(db, handler);
    makeReady(db);
    await runUntilIdle(db, handler);
    expect(eventStatus(db, eventId)).toBe('done');
  });

  it('a failed close of the asking event retries the batch instead of stranding it', async () => {
    const db = createSqliteD1(SCHEMA);
    const { id: eventId } = await enqueueEvent(db, { source: 'g', sourceId: 'd', kind: 'webhook' });
    hold(db, eventId);
    const req = await requestApproval(db, { eventId, tool: { name: 'x' }, summary: 's' });
    await decideApproval(db, req.token, { decision: 'deny' }); // lands before the event is parked
    db.raw.prepare("UPDATE agent_events SET status = 'deferred', defer_reason = ? WHERE id = ?").run(`awaiting approval ${req.token}`, eventId);
    let failOnce = true;
    const flaky = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') return (sql: string) => {
          if (failOnce && sql.includes("SET status = 'done'") && sql.includes('defer_reason')) { failOnce = false; throw new Error('D1_ERROR: network'); }
          return target.prepare(sql);
        };
        return Reflect.get(target, prop);
      },
    }) as DB;
    const inner = vi.fn(async () => undefined);
    const handler = withApprovals({ db: () => flaky, tools: {} }, inner);
    const first = await runUntilIdle(flaky, handler);
    expect(first.runs[0]).toMatchObject({ retried: 1 });
    expect(inner).not.toHaveBeenCalled();
    makeReady(db);
    await runUntilIdle(db, handler);
    expect(eventStatus(db, eventId)).toBe('done');
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('a decision closes only events deferred for an approval', async () => {
    const db = createSqliteD1(SCHEMA);
    const { id: eventId } = await enqueueEvent(db, { source: 'g', sourceId: 'd', kind: 'webhook' });
    hold(db, eventId);
    const req = await requestApproval(db, { eventId, tool: { name: 'x' }, summary: 's' });
    db.raw.prepare("UPDATE agent_events SET status = 'deferred', defer_reason = 'waiting on a human reply' WHERE id = ?").run(eventId);
    await decideApproval(db, req.token, { decision: 'deny' });
    expect(eventStatus(db, eventId)).toBe('deferred');
  });
});

describe('every request ends in one tool_result', () => {
  it('an approval event exhausted mid-call is finished by the sweep as outcome unknown', async () => {
    const db = createSqliteD1(SCHEMA);
    const merge = vi.fn(async () => 'ok');
    const handler = withApprovals({ db: () => db, tools: { merge_pr: merge } }, async () => undefined);
    const token = await approved(db);
    // The last attempt started the call and the isolate died.
    db.raw.prepare("UPDATE agent_approvals SET status = 'executing' WHERE id = ?").run(token);
    db.raw.prepare("UPDATE agent_events SET status = 'claimed', attempts = max_attempts, claim_id = 'c', lease_until = '2000-01-01T00:00:00.000Z' WHERE kind = 'approval'").run();
    const { runs } = await runUntilIdle(db, handler);
    expect(runs[0]?.exhausted).toBe(1);
    expect(await expireApprovals(db)).toEqual({ expired: 0, stuck: 1, principals: ['operator'] });
    expect(merge).not.toHaveBeenCalled();
    expect(results(db)).toEqual([expect.objectContaining({ status: 'failed', error: expect.stringMatching(/outcome unknown/) })]);
    expect(await expireApprovals(db)).toEqual({ expired: 0, stuck: 0, principals: [] });
  });

  it('approval events get 20 attempts; one that still fails for good is reported as never run', async () => {
    const db = createSqliteD1(SCHEMA);
    const token = await approved(db);
    expect(db.raw.prepare("SELECT max_attempts FROM agent_events WHERE kind = 'approval'").get()).toEqual({ max_attempts: 20 });
    db.raw.prepare("UPDATE agent_events SET status = 'failed' WHERE kind = 'approval'").run();
    expect((await expireApprovals(db)).stuck).toBe(1);
    expect((await getApproval(db, token))?.status).toBe('failed');
    expect(results(db)).toEqual([expect.objectContaining({ status: 'failed', error: expect.stringMatching(/did not run/) })]);
  });
});

describe('a lost approved → executing race', () => {
  it('the loser retries instead of settling, so a winner that dies is still reported', async () => {
    const db = createSqliteD1(SCHEMA);
    const merge = vi.fn(async () => 'ok');
    const token = await approved(db);
    // Another run (that lost its lease) wins the compare-and-set right before ours, then dies mid-call.
    const racing = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') return (sql: string) => {
          if (sql.includes("SET status = 'executing'")) target.raw.prepare("UPDATE agent_approvals SET status = 'executing' WHERE id = ?").run(token);
          return target.prepare(sql);
        };
        return Reflect.get(target, prop);
      },
    }) as DB;
    const first = await runUntilIdle(racing, withApprovals({ db: () => racing, tools: { merge_pr: merge } }, async () => undefined));
    expect(first.runs[0]).toMatchObject({ retried: 1, done: 0 });
    expect(merge).not.toHaveBeenCalled();
    makeReady(db);
    await runUntilIdle(db, withApprovals({ db: () => db, tools: { merge_pr: merge } }, async () => undefined));
    expect(merge).not.toHaveBeenCalled();
    expect(results(db)).toEqual([expect.objectContaining({ status: 'failed', error: expect.stringMatching(/outcome unknown/) })]);
  });
});

describe('a late result', () => {
  it('a call that throws after its run lost the lease keeps its error on the row', async () => {
    const db = createSqliteD1(SCHEMA);
    const token = await approved(db, 'slow');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const handler = withApprovals({ db: () => db, tools: { slow: async () => { await gate; throw new Error('merge conflict'); } } }, async () => undefined);
    const first = runUntilIdle(db, handler, { leaseMs: 50 });
    await new Promise((r) => setTimeout(r, 20));
    db.raw.prepare("UPDATE agent_events SET lease_until = '2000-01-01T00:00:00.000Z' WHERE kind = 'approval'").run();
    await runUntilIdle(db, handler);
    release();
    await first;
    expect((await getApproval(db, token))?.error).toMatch(/outcome unknown.*later failed: merge conflict/);
    expect(results(db)).toHaveLength(1);
  });

  it('a call that returns after its run lost the lease keeps its real result on the row', async () => {
    const db = createSqliteD1(SCHEMA);
    const token = await approved(db, 'slow');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const handler = withApprovals({ db: () => db, tools: { slow: async () => { await gate; return { merged: true }; } } }, async () => undefined);
    const first = runUntilIdle(db, handler, { leaseMs: 50 });
    await new Promise((r) => setTimeout(r, 20));
    // The lease lapses and a second runner reclaims the event.
    db.raw.prepare("UPDATE agent_events SET lease_until = '2000-01-01T00:00:00.000Z' WHERE kind = 'approval'").run();
    await runUntilIdle(db, handler);
    release();
    await first;
    expect(await getApproval(db, token)).toMatchObject({ status: 'failed', result: { merged: true }, error: expect.stringMatching(/later returned/) });
    expect(results(db)).toHaveLength(1);
  });
});

describe('requestKey', () => {
  it('reused for a different call is an error, not a silent duplicate', async () => {
    const db = createSqliteD1(SCHEMA);
    const { id: eventId } = await enqueueEvent(db, { source: 'g', sourceId: 'd', kind: 'webhook' });
    hold(db, eventId);
    await requestApproval(db, { eventId, requestKey: 'k', tool: { name: 'merge_pr', input: { pr: 1 } }, summary: 's' });
    await expect(requestApproval(db, { eventId, requestKey: 'k', tool: { name: 'merge_pr', input: { pr: 2 } }, summary: 's' }))
      .rejects.toThrow(/different call/);
  });
});
