// #75: defineContract invariants and state machines are enforced at runtime,
// not only declared. Unit tests for the helper against all four contracts,
// then route/service integration on the real schema.sql in node:sqlite.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { createSqliteD1 } from './helpers/sqlite-d1.js';
import {
  ContractViolationError,
  enforceInvariants,
  invariantViolations,
  sourceStates,
  terminalStates,
  sqlIn,
  sqlNotIn,
} from '../src/contracts/enforce.js';
import { AgendaItemContract } from '../src/contracts/agenda-item.contract.js';
import { CCTaskContract } from '../src/contracts/cc-task.contract.js';
import { GoalContract } from '../src/contracts/goal.contract.js';
import { MemoryEntryContract } from '../src/contracts/memory-entry.contract.js';
import { ccTasks } from '../src/routes/cc-tasks.js';
import { updateGoalStatus, addGoal } from '../src/kernel/memory/goals.js';
import { resolveAgendaItem } from '../src/kernel/memory/agenda.js';
import { toolAegisUpdateGoal } from '../src/mcp/handlers.js';
import type { EdgeEnv } from '../src/kernel/dispatch.js';

const SCHEMA = readFileSync(fileURLToPath(new URL('../schema.sql', import.meta.url)), 'utf8');

describe('enforce helpers', () => {
  it('derives source and terminal states from each state machine', () => {
    expect(sourceStates(CCTaskContract, 'start')).toEqual(['pending']);
    expect(sourceStates(CCTaskContract, 'cancel').sort()).toEqual(['pending', 'running']);
    expect(terminalStates(CCTaskContract).sort()).toEqual(['cancelled', 'completed', 'failed']);
    expect(sourceStates(GoalContract, 'resume')).toEqual(['paused']);
    expect(sourceStates(GoalContract, 'complete').sort()).toEqual(['active', 'paused']);
    expect(terminalStates(GoalContract).sort()).toEqual(['completed', 'failed']);
    expect(sourceStates(AgendaItemContract, 'resolve')).toEqual(['active']);
    expect(terminalStates(MemoryEntryContract).sort()).toEqual(['canonical', 'refuted']);
    expect(() => sourceStates(CCTaskContract, 'nope')).toThrow(/no transition/);
  });

  it('builds quoted SQL guards', () => {
    expect(sqlIn('status', ['a', "b'c"])).toBe("status IN ('a', 'b''c')");
    expect(sqlNotIn('status', ['x'])).toBe("status NOT IN ('x')");
    expect(sqlNotIn('status', [])).toBe('1 = 1');
    expect(() => sqlIn('status', [])).toThrow();
  });

  it('runs only the invariants that apply to the operation, for every contract', () => {
    // CCTask
    expect(invariantViolations(CCTaskContract, 'start', { authority: 'proposed', status: 'running', approvedAt: null }))
      .toEqual([{ invariant: 'proposed_task_needs_approval', message: 'Proposed tasks require approval before execution' }]);
    expect(invariantViolations(CCTaskContract, 'complete', { authority: 'proposed', status: 'running', approvedAt: null })).toEqual([]);
    expect(invariantViolations(CCTaskContract, 'complete', { status: 'completed', completedAt: null })[0].invariant).toBe('completed_has_timestamp');
    // Goal
    expect(invariantViolations(GoalContract, 'complete', { status: 'completed', completedAt: null })[0].invariant).toBe('completed_has_timestamp');
    expect(invariantViolations(GoalContract, 'complete', { status: 'completed', completedAt: 'now' })).toEqual([]);
    // AgendaItem
    expect(invariantViolations(AgendaItemContract, 'resolve', { status: 'done', resolvedAt: null })[0].invariant).toBe('resolved_has_timestamp');
    // MemoryEntry
    expect(invariantViolations(MemoryEntryContract, 'refute', { validationStage: 'canonical' })[0].invariant).toBe('refuted_entry_not_canonical');
    expect(invariantViolations(MemoryEntryContract, 'promoteToCanonical', { validationStage: 'canonical', confidence: 0.5 })[0].invariant).toBe('high_confidence_for_canonical');
    expect(invariantViolations(MemoryEntryContract, 'promoteToCanonical', { validationStage: 'canonical', confidence: 0.95 })).toEqual([]);
  });

  it('enforceInvariants throws a structured ContractViolationError', () => {
    try {
      enforceInvariants(CCTaskContract, 'start', { authority: 'proposed', status: 'running' });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ContractViolationError);
      expect(error).toMatchObject({ code: 'contract_violation', contract: 'CCTask', operation: 'start' });
      expect((error as ContractViolationError).violations[0].invariant).toBe('proposed_task_needs_approval');
    }
    expect(() => enforceInvariants(CCTaskContract, 'start', { authority: 'operator', status: 'running' })).not.toThrow();
  });
});

describe('cc-tasks routes enforce the CCTask contract', () => {
  let db: ReturnType<typeof createSqliteD1>;
  const insert = (id: string, fields: Record<string, unknown>) => {
    const row = { id, title: id, repo: 'demo', prompt: 'p', ...fields };
    const cols = Object.keys(row);
    db.raw.prepare(`INSERT INTO cc_tasks (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...(Object.values(row) as never[]));
  };
  const status = (id: string) => (db.raw.prepare('SELECT status FROM cc_tasks WHERE id = ?').get(id) as { status: string }).status;
  const app = () => {
    const a = new Hono<any>();
    a.use('*', async (c, next) => { (c.env as any) = { DB: db }; await next(); });
    a.route('/', ccTasks);
    return a;
  };
  const post = (path: string, body: unknown = {}) => app().request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  const fresh = () => { db = createSqliteD1(SCHEMA); };

  it('refuses to start an unapproved proposed task, naming the invariant, and writes nothing', async () => {
    fresh();
    insert('p1', { authority: 'proposed' });
    const res = await post('/api/cc-tasks/p1/start', { session_id: 's' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: 'contract_violation',
      violations: [{ invariant: 'proposed_task_needs_approval' }],
    });
    expect(status('p1')).toBe('pending');
  });

  it('starts an approved proposed task and an operator task', async () => {
    fresh();
    insert('p2', { authority: 'proposed', approved_at: '2026-11-27 00:00:00', approved_by: 'rest' });
    insert('o1', { authority: 'operator' });
    expect((await post('/api/cc-tasks/p2/start')).status).toBe(200);
    expect((await post('/api/cc-tasks/o1/start')).status).toBe(200);
    expect(status('p2')).toBe('running');
    expect(status('o1')).toBe('running');
  });

  it('a failure after the task is marked running still answers 200 (a 5xx would make the runner skip a running task)', async () => {
    fresh();
    insert('b1', { authority: 'operator' });
    const failing = Object.create(db) as D1Database;
    (failing as any).prepare = (sql: string) => {
      if (sql.includes('SELECT github_issue_repo')) throw new Error('D1 hiccup');
      return db.prepare(sql);
    };
    const a = new Hono<any>();
    a.use('*', async (c, next) => { (c.env as any) = { DB: failing }; await next(); });
    a.route('/', ccTasks);
    const res = await a.request('/api/cc-tasks/b1/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(200);
    expect(status('b1')).toBe('running');
  });

  it('404 for a missing task; 409 when the task is not pending', async () => {
    fresh();
    insert('r1', { authority: 'operator', status: 'running' });
    insert('c1', { authority: 'operator', status: 'cancelled' });
    expect((await post('/api/cc-tasks/missing/start')).status).toBe(404);
    expect((await post('/api/cc-tasks/r1/start')).status).toBe(409);
    expect((await post('/api/cc-tasks/c1/start')).status).toBe(409);
    expect(status('c1')).toBe('cancelled');
  });

  it('refuses to complete a task in a terminal state, leaving it unchanged', async () => {
    fresh();
    for (const s of ['cancelled', 'completed', 'failed']) insert(`t-${s}`, { authority: 'operator', status: s, error: 'kept' });
    for (const s of ['cancelled', 'completed', 'failed']) {
      const res = await post(`/api/cc-tasks/t-${s}/complete`, { status: 'completed', result: 'overwritten?' });
      expect(res.status, s).toBe(409);
      expect(status(`t-${s}`)).toBe(s);
    }
    // A failed completion of a cancelled task must not cascade-cancel dependents either.
    insert('dep', { authority: 'operator', depends_on: 't-cancelled' });
    expect((await post('/api/cc-tasks/t-cancelled/complete', { status: 'failed', error: 'x' })).status).toBe(409);
    expect(status('dep')).toBe('pending');
  });

  it('a cancelled task keeps the PR link a late /complete reports, and stays cancelled', async () => {
    fresh();
    insert('c2', { authority: 'operator', status: 'cancelled' });
    const res = await post('/api/cc-tasks/c2/complete', { status: 'completed', pr_url: 'https://github.com/o/r/pull/7', branch: 'auto/c2' });
    expect(res.status).toBe(409);
    expect(db.raw.prepare('SELECT status, pr_url, branch FROM cc_tasks WHERE id = ?').get('c2'))
      .toEqual({ status: 'cancelled', pr_url: 'https://github.com/o/r/pull/7', branch: 'auto/c2' });
  });

  it('completes a running task, and still completes a pending one (a lost /start must not cause a re-run)', async () => {
    fresh();
    insert('r2', { authority: 'operator', status: 'running' });
    insert('p3', { authority: 'operator' });
    expect((await post('/api/cc-tasks/r2/complete', { status: 'completed', result: 'ok' })).status).toBe(200);
    expect((await post('/api/cc-tasks/p3/complete', { status: 'failed', error: 'boom' })).status).toBe(200);
    expect(status('r2')).toBe('completed');
    expect(status('p3')).toBe('failed');
    expect((db.raw.prepare('SELECT completed_at FROM cc_tasks WHERE id = ?').get('r2') as { completed_at: string }).completed_at).toBeTruthy();
  });
});

describe('goals follow the Goal state machine', () => {
  const goalRow = (db: ReturnType<typeof createSqliteD1>, id: string) =>
    db.raw.prepare('SELECT status, completed_at FROM agent_goals WHERE id = ?').get(id) as { status: string; completed_at: string | null };

  it('allows active → paused → active → completed, and nothing out of completed', async () => {
    const db = createSqliteD1(SCHEMA);
    const id = await addGoal(db, 'g', null, 6);
    expect(await updateGoalStatus(db, id, 'paused')).toBe(true);
    expect(await updateGoalStatus(db, id, 'active')).toBe(true);
    expect(await updateGoalStatus(db, id, 'completed')).toBe(true);
    const done = goalRow(db, id);
    expect(done.status).toBe('completed');
    expect(done.completed_at).toBeTruthy();

    // Pausing a completed goal used to set completed_at = NULL and revive it.
    expect(await updateGoalStatus(db, id, 'paused')).toBe(false);
    expect(await updateGoalStatus(db, id, 'active')).toBe(false);
    expect(await updateGoalStatus(db, id, 'failed')).toBe(false);
    expect(goalRow(db, id)).toEqual(done);
  });

  it('resume only from paused; unknown goal returns false', async () => {
    const db = createSqliteD1(SCHEMA);
    const id = await addGoal(db, 'g', null, 6);
    expect(await updateGoalStatus(db, id, 'active')).toBe(false); // active → active is not a transition
    expect(await updateGoalStatus(db, 'nope', 'paused')).toBe(false);
  });

  it('the MCP tool reports a refused transition as an error', async () => {
    const db = createSqliteD1(SCHEMA);
    const id = await addGoal(db, 'g', null, 6);
    await updateGoalStatus(db, id, 'failed');
    const result = await toolAegisUpdateGoal({ id, status: 'paused' }, { db } as unknown as EdgeEnv);
    expect(result.isError).toBe(true);
    expect(goalRow(db, id).status).toBe('failed');
  });
});

describe('agenda follows the AgendaItem state machine', () => {
  it('resolves an active item once; a second resolve or dismiss is refused', async () => {
    const db = createSqliteD1(SCHEMA);
    db.raw.prepare("INSERT INTO agent_agenda (item, priority) VALUES ('x', 'low')").run();
    const id = (db.raw.prepare('SELECT id FROM agent_agenda').get() as { id: number }).id;
    await resolveAgendaItem(db, id, 'done');
    const row = db.raw.prepare('SELECT status, resolved_at FROM agent_agenda WHERE id = ?').get(id) as { status: string; resolved_at: string };
    expect(row.status).toBe('done');
    expect(row.resolved_at).toBeTruthy();
    await expect(resolveAgendaItem(db, id, 'dismissed')).rejects.toThrow(/not in 'active' state/);
  });
});
