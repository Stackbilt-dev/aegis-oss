// #80: run a single scheduled task by name, on demand, operator-only.
// Drives the real scheduler against the real schema.sql in node:sqlite. Only
// the task bodies are mocked, so the test sees exactly what a run records.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

const { consolidation, issueWatcher } = vi.hoisted(() => ({
  consolidation: vi.fn(async () => {}),
  issueWatcher: vi.fn(async () => {}),
}));
vi.mock('../src/kernel/scheduled/consolidation.js', () => ({ runMemoryConsolidation: consolidation }));
vi.mock('../src/kernel/scheduled/issue-watcher.js', () => ({ runIssueWatcher: issueWatcher }));

import {
  listCoreScheduledTasks,
  listScheduledTasks,
  runScheduledTask,
  runNamedScheduledTask,
} from '../src/kernel/scheduled/index.js';
import { createScheduledTaskRoutes } from '../src/routes/scheduled-tasks.js';
import { bearerAuth } from '../src/auth.js';
import { createAegisApp } from '../src/core.js';
import { operatorConfig } from '../src/operator/index.js';
import type { EdgeEnv } from '../src/kernel/dispatch.js';

const SCHEMA = readFileSync(fileURLToPath(new URL('../schema.sql', import.meta.url)), 'utf8');
const SOURCE = readFileSync(fileURLToPath(new URL('../src/kernel/scheduled/index.ts', import.meta.url)), 'utf8');

let db: ReturnType<typeof createSqliteD1>;
const env = () => ({ db } as unknown as EdgeEnv);
const runs = () => db.raw.prepare('SELECT task_name, status, error_message FROM task_runs ORDER BY id').all();

beforeEach(() => {
  db = createSqliteD1(SCHEMA);
  consolidation.mockReset().mockResolvedValue(undefined);
  issueWatcher.mockReset().mockResolvedValue(undefined);
});

describe('core task registry', () => {
  it('lists every task once, in cycle order', () => {
    const names = listCoreScheduledTasks().map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names[0]).toBe('escalation');
    expect(names).toContain('consolidation');
    expect(names.at(-1)).toBe('dreaming');
  });

  it('every task the cycle runs by name is in the registry', () => {
    const called = [...SOURCE.matchAll(/runCore\(env, state, '([^']+)'\)/g)].map((m) => m[1]);
    expect(called.length).toBeGreaterThan(25);
    const names = new Set(listCoreScheduledTasks().map((t) => t.name));
    for (const name of called) expect(names.has(name), name).toBe(true);
    // heartbeat is run with escalation's stale items, outside runCore
    expect(names.has('heartbeat')).toBe(true);
  });
});

describe('runScheduledTask', () => {
  it('runs only the named task and records it like a cycle run', async () => {
    const result = await runScheduledTask(env(), 'consolidation');
    expect(result).toMatchObject({ name: 'consolidation', status: 'ok' });
    expect(consolidation).toHaveBeenCalledTimes(1);
    expect(issueWatcher).not.toHaveBeenCalled();
    expect(runs()).toEqual([{ task_name: 'consolidation', status: 'ok', error_message: null }]);
    // schema.sql has no task_audit_chain table; the audit write is best-effort
    // and must not fail the run (same as a cycle run).
  });

  it('skips the cycle hour gate (issue-watcher is 2-hourly in the cycle)', async () => {
    await runScheduledTask(env(), 'issue-watcher');
    expect(issueWatcher).toHaveBeenCalledTimes(1);
  });

  it('a failing task resolves with status error and records the message', async () => {
    consolidation.mockRejectedValueOnce(new Error('boom'));
    const result = await runScheduledTask(env(), 'consolidation');
    expect(result).toMatchObject({ name: 'consolidation', status: 'error', error: 'boom' });
    expect(runs()).toEqual([{ task_name: 'consolidation', status: 'error', error_message: 'boom' }]);
  });

  it('returns null for an unknown name and records nothing', async () => {
    expect(await runScheduledTask(env(), 'nope')).toBeNull();
    expect(runs()).toEqual([]);
  });
});

describe('runNamedScheduledTask with extensions', () => {
  it('runs an extension task by name', async () => {
    const run = vi.fn(async () => {});
    const out = await runNamedScheduledTask(env(), 'my-task', [{ name: 'my-task', phase: 'cron', run }]);
    expect(out).toMatchObject({ kind: 'ran', source: 'extension', result: { status: 'ok' } });
    expect(run).toHaveBeenCalledTimes(1);
    expect(runs()).toEqual([{ task_name: 'my-task', status: 'ok', error_message: null }]);
  });

  it('refuses a name registered twice rather than picking one', async () => {
    const run = vi.fn(async () => {});
    expect(await runNamedScheduledTask(env(), 'consolidation', [{ name: 'consolidation', phase: 'cron', run }]))
      .toEqual({ kind: 'ambiguous' });
    expect(await runNamedScheduledTask(env(), 'x', [{ name: 'x', phase: 'cron', run }, { name: 'x', phase: 'heartbeat', run }]))
      .toEqual({ kind: 'ambiguous' });
    expect(run).not.toHaveBeenCalled();
    expect(consolidation).not.toHaveBeenCalled();
  });

  it('lists core then extension tasks with their source', () => {
    const list = listScheduledTasks([{ name: 'my-task', phase: 'cron', run: async () => {} }]);
    expect(list[0]).toEqual({ name: 'escalation', phase: 'heartbeat', source: 'core' });
    expect(list.at(-1)).toEqual({ name: 'my-task', phase: 'cron', source: 'extension' });
  });
});

describe('HTTP: /api/scheduled-tasks', () => {
  function app() {
    const a = new Hono<any>();
    a.use('*', bearerAuth);
    a.route('/', createScheduledTaskRoutes({ buildEnv: () => env() }));
    return a;
  }
  const bindings = () => ({ AEGIS_TOKEN: 'secret', DB: db });
  const post = (path: string, token?: string) => app().request(path, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }, bindings());

  it('refuses without the operator token and runs nothing', async () => {
    expect((await post('/api/scheduled-tasks/consolidation/run')).status).toBe(401);
    expect((await post('/api/scheduled-tasks/consolidation/run', 'wrong')).status).toBe(401);
    expect((await app().request('/api/scheduled-tasks', {}, bindings())).status).toBe(401);
    expect(consolidation).not.toHaveBeenCalled();
  });

  it('runs the named task and reports its result', async () => {
    const res = await post('/api/scheduled-tasks/consolidation/run', 'secret');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: 'consolidation', status: 'ok', source: 'core' });
    expect(consolidation).toHaveBeenCalledTimes(1);
  });

  it('500 with the error when the task fails; 404 for an unknown task', async () => {
    consolidation.mockRejectedValueOnce(new Error('boom'));
    const fail = await post('/api/scheduled-tasks/consolidation/run', 'secret');
    expect(fail.status).toBe(500);
    expect(await fail.json()).toMatchObject({ status: 'error', error: 'boom' });
    expect((await post('/api/scheduled-tasks/nope/run', 'secret')).status).toBe(404);
  });

  it('GET lists the tasks', async () => {
    const res = await app().request('/api/scheduled-tasks', { headers: { Authorization: 'Bearer secret' } }, bindings());
    expect(res.status).toBe(200);
    const body = await res.json() as { tasks: Array<{ name: string }> };
    expect(body.tasks.map((t) => t.name)).toContain('dreaming');
  });
});

describe('createAegisApp', () => {
  it('mounts the route with extension tasks and exposes runScheduledTask', async () => {
    const run = vi.fn(async () => {});
    const aegis = createAegisApp({
      operator: operatorConfig,
      scheduledTasks: [{ name: 'my-task', phase: 'cron', run }],
      buildEnv: () => env(),
    });
    const res = await aegis.app.request('/api/scheduled-tasks/my-task/run', {
      method: 'POST', headers: { Authorization: 'Bearer secret' },
    }, { AEGIS_TOKEN: 'secret', DB: db });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: 'my-task', source: 'extension', status: 'ok' });
    expect(await aegis.runScheduledTask(env(), 'consolidation')).toMatchObject({ kind: 'ran', source: 'core' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(consolidation).toHaveBeenCalledTimes(1);
  });

  it('without buildEnv the routes are not mounted (a default env could make tasks skip work)', async () => {
    const aegis = createAegisApp({ operator: operatorConfig, scheduledTasks: [{ name: 'my-task', phase: 'cron', run: async () => {} }] });
    const res = await aegis.app.request('/api/scheduled-tasks/my-task/run', {
      method: 'POST', headers: { Authorization: 'Bearer secret' },
    }, { AEGIS_TOKEN: 'secret', DB: db });
    expect(res.status).toBe(404);
    expect(aegis.coreRoutes.scheduledTasks).toBeUndefined();
    expect(await aegis.runScheduledTask(env(), 'my-task')).toMatchObject({ kind: 'ran', source: 'extension' });
  });

  it('a manual run gets the env from the configured builder, the one cron uses', async () => {
    let seen: unknown;
    const aegis = createAegisApp({
      operator: operatorConfig,
      scheduledTasks: [{ name: 'needs-wiki', phase: 'cron', run: async (e: any) => { seen = e.wikiBinding; } }],
      buildEnv: (raw: any) => ({ ...env(), wikiBinding: raw.WIKI }) as unknown as EdgeEnv,
    });
    const res = await aegis.app.request('/api/scheduled-tasks/needs-wiki/run', {
      method: 'POST', headers: { Authorization: 'Bearer secret' },
    }, { AEGIS_TOKEN: 'secret', DB: db, WIKI: 'wiki-binding' });
    expect(res.status).toBe(200);
    expect(seen).toBe('wiki-binding');
  });

  it('hands the run to waitUntil so a client disconnect does not cancel it', async () => {
    const waitUntil = vi.fn();
    const a = new Hono<any>();
    a.route('/', createScheduledTaskRoutes({ buildEnv: () => env() }));
    const res = await a.request('/api/scheduled-tasks/consolidation/run', { method: 'POST' }, { DB: db },
      { waitUntil, passThroughOnException: () => {} } as unknown as ExecutionContext);
    expect(res.status).toBe(200);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await expect(waitUntil.mock.calls[0][0]).resolves.toMatchObject({ kind: 'ran' });
  });

  it('the cron cycle still runs extension tasks and records them', async () => {
    // Only the extension loop is observable cheaply; core tasks are covered above.
    const run = vi.fn(async () => { throw new Error('ext fail'); });
    const { runExtensionTask } = await import('../src/kernel/scheduled/index.js');
    const r = await runExtensionTask(env(), { name: 'ext', phase: 'cron', run });
    expect(r).toMatchObject({ status: 'error', error: 'ext fail' });
    expect(runs()).toEqual([{ task_name: 'ext', status: 'error', error_message: 'ext fail' }]);
  });
});
