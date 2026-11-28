// #100 step 2: deferred approvals, tool-call-only resume (option 3).
// Real schema.sql and migration on node:sqlite.
// Acceptance: deferred → approve → the stored call runs once and its result
// reaches a fresh run as a tool_result event; deny → a refusal, nothing runs;
// an expired or reused token is rejected.

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { createSqliteD1 } from './helpers/sqlite-d1.js';
import { enqueueEvent, type AgentEvent } from '../src/kernel/events.js';
import { drainOnce, runUntilIdle, type RunContext, type RunOutcome } from '../src/kernel/runner.js';
import {
  requestApproval, approvalOutcome, decideApproval, expireApprovals, getApproval, listApprovals,
  withApprovals, handleApprovalOperatorTool, createApprovalExpiryTask, APPROVAL_AGENDA_PREFIX,
} from '../src/kernel/approvals.js';
import { resolveAgendaItem } from '../src/kernel/memory/agenda.js';
import { createApprovalRoutes } from '../src/routes/approvals.js';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const SCHEMA = read('../schema.sql');
const MIGRATION = read('../migrations/0007_agent_approvals.sql');
type DB = ReturnType<typeof createSqliteD1>;
/** Put an event back in a run's hands, as when a run asks again on a retry. */
const hold = (db: DB, id: string) =>
  db.raw.prepare("UPDATE agent_events SET status = 'claimed', claim_id = 'c', lease_until = '2999-01-01T00:00:00.000Z' WHERE id = ?").run(id);

const events = (db: DB) =>
  db.raw.prepare('SELECT id, source, source_id, kind, payload, status FROM agent_events ORDER BY created_at, rowid').all() as Array<Record<string, string>>;
const eventStatus = (db: DB, id: string) =>
  (db.raw.prepare('SELECT status FROM agent_events WHERE id = ?').get(id) as { status: string }).status;
const results = (db: DB) => events(db).filter((e) => e.kind === 'tool_result').map((e) => JSON.parse(e.payload).tool_result);

/** An agent run that asks for approval to merge, then reads the tool_result when it arrives. */
function agent(db: DB) {
  const seen: AgentEvent[] = [];
  const handle = async (batch: AgentEvent[], ctx: RunContext) => {
    const out: Record<string, RunOutcome> = {};
    for (const event of batch) {
      seen.push(event);
      if (event.kind === 'webhook') {
        const req = await requestApproval(db, {
          eventId: event.id, principal: ctx.principal, runId: ctx.runId,
          tool: { name: 'merge_pr', input: { repo: 'o/r', pr: 7 } }, summary: 'Merge o/r#7',
        });
        out[event.id] = approvalOutcome(req);
      } else {
        out[event.id] = { status: 'done' };
      }
    }
    return out;
  };
  return { seen, handle };
}

async function setup(principal = 'operator') {
  const db = createSqliteD1(SCHEMA);
  const merge = vi.fn(async (input: unknown) => ({ merged: true, input }));
  const a = agent(db);
  const handler = withApprovals({ db: () => db, tools: { merge_pr: merge } }, a.handle);
  const { id: eventId } = await enqueueEvent(db, { source: 'github', sourceId: 'd1', kind: 'webhook', payload: {}, principal });
  const first = await drainOnce(db, handler, { principal });
  const approval = (await listApprovals(db, { principal }))[0];
  return { db, merge, a, handler, eventId, first, approval };
}

describe('schema and migration', () => {
  it('migration 0007 creates the same table as schema.sql and is re-runnable', () => {
    const cols = (sql: string) => createSqliteD1(sql).raw.prepare("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('agent_approvals')").all();
    const m = createSqliteD1('');
    m.raw.exec(MIGRATION); m.raw.exec(MIGRATION);
    expect(cols(MIGRATION)).toEqual(cols(SCHEMA));
  });
});

describe('request', () => {
  it('parks the asking event, writes one approval and an agenda notification', async () => {
    const { db, first, eventId, approval, merge } = await setup();
    expect(first.deferred).toBe(1);
    expect(eventStatus(db, eventId)).toBe('deferred');
    expect(approval).toMatchObject({ status: 'pending', toolName: 'merge_pr', toolInput: { repo: 'o/r', pr: 7 }, eventId });
    const agenda = db.raw.prepare('SELECT item, status, context FROM agent_agenda').all() as Array<Record<string, string>>;
    expect(agenda).toHaveLength(1);
    expect(agenda[0].item.startsWith(APPROVAL_AGENDA_PREFIX)).toBe(true);
    expect(JSON.parse(agenda[0].context).approval_token).toBe(approval.token);
    expect(merge).not.toHaveBeenCalled();
  });

  it('the same call from a retried run gets the same token; a different call gets its own agenda item', async () => {
    const { db, eventId, approval } = await setup();
    hold(db, eventId);
    const again = await requestApproval(db, { eventId, tool: { name: 'merge_pr', input: { repo: 'o/r', pr: 7 } }, summary: 'Merge o/r#7' });
    expect(again).toMatchObject({ token: approval.token, duplicate: true });
    const other = await requestApproval(db, { eventId, tool: { name: 'merge_pr', input: { repo: 'o/r', pr: 8 } }, summary: 'Merge o/r#8' });
    expect(other.duplicate).toBe(false);
    expect(other.token).not.toBe(approval.token);
    // addAgendaItem's fuzzy dedup would have folded these two into one item.
    expect(db.raw.prepare('SELECT COUNT(*) AS n FROM agent_agenda').get()).toEqual({ n: 2 });
  });

  it('refuses an event outside the principal\'s inbox, and bad input', async () => {
    const { db, eventId } = await setup();
    // setup() left the event deferred: only the run holding it may ask.
    await expect(requestApproval(db, { eventId, tool: { name: 'x' }, summary: 's' })).rejects.toThrow(/deferred/);
    hold(db, eventId);
    await expect(requestApproval(db, { eventId, principal: 'other', tool: { name: 'x' }, summary: 's' })).rejects.toThrow(/inbox/);
    await expect(requestApproval(db, { eventId: 'nope', tool: { name: 'x' }, summary: 's' })).rejects.toThrow(/inbox/);
    await expect(requestApproval(db, { eventId, tool: { name: '' }, summary: 's' })).rejects.toThrow(/tool.name/);
    await expect(requestApproval(db, { eventId, tool: { name: 'x' }, summary: 's', ttlMs: 10 })).rejects.toThrow(/ttlMs/);
    await expect(requestApproval(db, { eventId, tool: { name: 'x', input: 'y'.repeat(70_000) }, summary: 's' })).rejects.toThrow(/exceeds/);
  });
});

describe('approve', () => {
  it('runs exactly the stored call once and hands the result to a fresh run', async () => {
    const { db, merge, a, handler, eventId, approval } = await setup();
    const decided = await decideApproval(db, approval.token, { decision: 'approve', decidedBy: 'kurt', note: 'ok' });
    expect(decided).toMatchObject({ ok: true, approval: { status: 'approved', decidedBy: 'kurt' } });
    expect(eventStatus(db, eventId)).toBe('done');
    expect(db.raw.prepare('SELECT status FROM agent_agenda').get()).toEqual({ status: 'done' });

    const { runs } = await runUntilIdle(db, handler);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(merge).toHaveBeenCalledTimes(1);
    expect(merge.mock.calls[0][0]).toEqual({ repo: 'o/r', pr: 7 });

    const delivered = a.seen.filter((e) => e.kind === 'tool_result');
    expect(delivered).toHaveLength(1);
    expect((delivered[0].payload as { tool_result: unknown }).tool_result).toMatchObject({
      token: approval.token, eventId, tool: 'merge_pr', status: 'executed', note: 'ok', decidedBy: 'kurt',
      result: { merged: true, input: { repo: 'o/r', pr: 7 } },
    });
    // The approval event itself never reaches the agent's handler.
    expect(a.seen.some((e) => e.kind === 'approval')).toBe(false);
    expect((await getApproval(db, approval.token))?.status).toBe('executed');
    expect(events(db).every((e) => e.status === 'done')).toBe(true);
  });

  it('a payload edited in the approval event cannot change the call', async () => {
    const { db, merge, handler, approval } = await setup();
    await decideApproval(db, approval.token, { decision: 'approve' });
    db.raw.prepare("UPDATE agent_events SET payload = json_set(payload, '$.approval.input', json('{\"pr\":999}')) WHERE kind = 'approval'").run();
    await runUntilIdle(db, handler);
    expect(merge.mock.calls[0][0]).toEqual({ repo: 'o/r', pr: 7 });
  });

  it('a retried approval event after an interrupted call never calls the tool again', async () => {
    const { db, merge, handler, approval } = await setup();
    await decideApproval(db, approval.token, { decision: 'approve' });
    // Simulate a run that moved it to executing and died mid-call.
    db.raw.prepare("UPDATE agent_approvals SET status = 'executing' WHERE id = ?").run(approval.token);
    await runUntilIdle(db, handler);
    expect(merge).not.toHaveBeenCalled();
    expect(results(db)).toEqual([expect.objectContaining({ status: 'failed', error: expect.stringMatching(/outcome unknown/) })]);
  });

  it('a throwing tool or a tool with no executor ends in a failed tool_result', async () => {
    const { db, a, approval, eventId } = await setup();
    const boom = withApprovals({ db: () => db, tools: { merge_pr: async () => { throw new Error('409 conflict'); } } }, a.handle);
    await decideApproval(db, approval.token, { decision: 'approve' });
    await runUntilIdle(db, boom);
    expect(results(db)).toEqual([expect.objectContaining({ status: 'failed', error: '409 conflict' })]);

    hold(db, eventId);
    const other = await requestApproval(db, { eventId, tool: { name: 'delete_repo', input: {} }, summary: 'Delete' });
    await decideApproval(db, other.token, { decision: 'approve' });
    await runUntilIdle(db, boom);
    expect(results(db)[1]).toMatchObject({ token: other.token, status: 'failed', error: expect.stringMatching(/no executor/) });
  });

  it('an approval event for another principal\'s token runs nothing', async () => {
    const { db, merge, handler, approval } = await setup();
    await decideApproval(db, approval.token, { decision: 'approve' });
    db.raw.prepare("UPDATE agent_events SET principal = 'mallory' WHERE kind = 'approval'").run();
    const s = await drainOnce(db, handler, { principal: 'mallory' });
    expect(s.failed).toBe(1);
    expect(merge).not.toHaveBeenCalled();
  });
});

describe('deny, reuse, expiry', () => {
  it('deny sends a refusal and runs nothing', async () => {
    const { db, merge, a, handler, approval, eventId } = await setup();
    const decided = await decideApproval(db, approval.token, { decision: 'deny', note: 'not now' });
    expect(decided.ok).toBe(true);
    expect(eventStatus(db, eventId)).toBe('done');
    expect(db.raw.prepare('SELECT status FROM agent_agenda').get()).toEqual({ status: 'dismissed' });
    await runUntilIdle(db, handler);
    expect(merge).not.toHaveBeenCalled();
    const delivered = a.seen.filter((e) => e.kind === 'tool_result');
    expect((delivered[0].payload as { tool_result: unknown }).tool_result).toMatchObject({ status: 'denied', note: 'not now' });
  });

  it('a reused token is rejected and changes nothing', async () => {
    const { db, approval } = await setup();
    await decideApproval(db, approval.token, { decision: 'deny' });
    const before = events(db).length;
    expect(await decideApproval(db, approval.token, { decision: 'approve' })).toMatchObject({ ok: false, reason: 'already_decided' });
    expect(await decideApproval(db, approval.token, { decision: 'deny' })).toMatchObject({ ok: false, reason: 'already_decided' });
    expect(events(db).length).toBe(before);
    expect((await getApproval(db, approval.token))?.status).toBe('denied');
  });

  it('an expired token is rejected, marked expired, and the agent gets a refusal', async () => {
    const { db, merge, handler, approval, eventId } = await setup();
    const later = new Date(Date.parse(approval.expiresAt) + 1);
    expect(await decideApproval(db, approval.token, { decision: 'approve', now: later })).toMatchObject({ ok: false, reason: 'expired' });
    expect((await getApproval(db, approval.token))?.status).toBe('expired');
    expect(eventStatus(db, eventId)).toBe('done');
    await runUntilIdle(db, handler);
    expect(merge).not.toHaveBeenCalled();
    expect(results(db)).toEqual([expect.objectContaining({ status: 'expired' })]);
  });

  it('unknown tokens and other principals\' tokens are not found', async () => {
    const { db, approval } = await setup();
    expect(await decideApproval(db, 'nope', { decision: 'approve' })).toEqual({ ok: false, reason: 'not_found' });
    expect(await decideApproval(db, approval.token, { decision: 'approve', principal: 'other' })).toEqual({ ok: false, reason: 'not_found' });
  });

  it('expireApprovals sweeps overdue requests once and reports their principals', async () => {
    const { db, approval } = await setup('ops');
    const later = new Date(Date.parse(approval.expiresAt) + 1);
    expect(await expireApprovals(db, { now: new Date() })).toEqual({ expired: 0, stuck: 0, principals: [] });
    expect(await expireApprovals(db, { now: later })).toEqual({ expired: 1, stuck: 0, principals: ['ops'] });
    expect(await expireApprovals(db, { now: later })).toEqual({ expired: 0, stuck: 0, principals: [] });
    expect(results(db)).toHaveLength(1);
  });

  it('the expiry task notifies each principal', async () => {
    const { db, approval } = await setup('ops');
    vi.useFakeTimers({ now: Date.parse(approval.expiresAt) + 1, toFake: ['Date'] });
    try {
      const notify = vi.fn(async () => {});
      await createApprovalExpiryTask({ notify }).run({ db });
      expect(notify).toHaveBeenCalledWith({ db }, 'ops');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the agenda item is only a notification', () => {
  it('resolving or dismissing it does not approve, and the decision still works', async () => {
    const { db, approval } = await setup();
    await resolveAgendaItem(db, approval.agendaId!, 'done');
    expect((await getApproval(db, approval.token))?.status).toBe('pending');
    expect(await decideApproval(db, approval.token, { decision: 'approve' })).toMatchObject({ ok: true });
  });
});

describe('a decision that lands before the asking run parked its event', () => {
  it('the asking event is closed when the tool_result is handled', async () => {
    const db = createSqliteD1(SCHEMA);
    const { id: eventId } = await enqueueEvent(db, { source: 'github', sourceId: 'd1', kind: 'webhook' });
    const merge = vi.fn(async () => 'ok');
    const handler = withApprovals({ db: () => db, tools: { merge_pr: merge } }, async (batch, ctx) => {
      const out: Record<string, RunOutcome> = {};
      for (const event of batch) {
        if (event.kind === 'webhook') {
          const req = await requestApproval(db, { eventId: event.id, runId: ctx.runId, tool: { name: 'merge_pr' }, summary: 'm' });
          // The operator answers while this run still holds the event.
          await decideApproval(db, req.token, { decision: 'approve' });
          out[event.id] = approvalOutcome(req);
        } else out[event.id] = { status: 'done' };
      }
      return out;
    });
    await runUntilIdle(db, handler);
    expect(merge).toHaveBeenCalledTimes(1);
    expect(eventStatus(db, eventId)).toBe('done');
  });
});

describe('operator surfaces', () => {
  function app(db: DB, notify = vi.fn(async () => {})) {
    const hono = new Hono();
    hono.route('/', createApprovalRoutes({ notify }) as unknown as Hono);
    const call = (method: string, path: string, body?: unknown) =>
      hono.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, { DB: db });
    return { call, notify };
  }

  it('REST: list, approve once (200, notify), then 409; unknown 404; expired 410', async () => {
    const { db, approval } = await setup('ops');
    const { call, notify } = app(db);
    const list = await (await call('GET', '/api/approvals')).json() as { approvals: unknown[] };
    expect(list.approvals).toHaveLength(1);
    expect((await call('GET', '/api/approvals?status=bogus')).status).toBe(400);

    const ok = await call('POST', `/api/approvals/${approval.token}/approve`, { note: 'go' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ approval: { status: 'approved', note: 'go' } });
    expect(notify).toHaveBeenCalledWith(expect.anything(), 'ops');
    expect((await call('POST', `/api/approvals/${approval.token}/deny`)).status).toBe(409);
    expect((await call('POST', '/api/approvals/nope/approve')).status).toBe(404);

    const { db: db2, approval: a2 } = await setup();
    db2.raw.prepare("UPDATE agent_approvals SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(a2.token);
    expect((await app(db2).call('POST', `/api/approvals/${a2.token}/approve`)).status).toBe(410);
  });

  it('MCP operator tools list and decide', async () => {
    const { db, approval } = await setup();
    const listed = await handleApprovalOperatorTool(db, 'list_approvals', {});
    expect(listed?.text).toContain(approval.token);
    expect(await handleApprovalOperatorTool(db, 'decide_approval', { token: approval.token, decision: 'maybe' })).toMatchObject({ isError: true });
    expect(await handleApprovalOperatorTool(db, 'decide_approval', { token: approval.token, decision: 'deny' })).toMatchObject({ text: expect.stringContaining('denied') });
    expect(await handleApprovalOperatorTool(db, 'decide_approval', { token: approval.token, decision: 'approve' })).toMatchObject({ isError: true });
    expect(await handleApprovalOperatorTool(db, 'other', {})).toBeNull();
  });
});
