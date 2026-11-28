// #100 step 5: scheduled tasks and agent messages on the event inbox. Real
// schema.sql on node:sqlite; every task body the cycle could run is replaced.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

const { boardSync, others } = vi.hoisted(() => ({ boardSync: vi.fn(), others: vi.fn() }));
vi.mock('../src/kernel/scheduled/board-sync.js', () => ({ runBoardSync: boardSync }));
vi.mock('../src/kernel/scheduled/heartbeat.js', () => ({ runHeartbeat: others }));
vi.mock('../src/kernel/scheduled/consolidation.js', () => ({ runMemoryConsolidation: others }));
vi.mock('../src/kernel/scheduled/self-improvement.js', () => ({
  runSelfImprovementAnalysis: others, runSelfImprovementHousekeeping: others, runInfraComplianceCheck: others,
}));
vi.mock('../src/kernel/scheduled/goals.js', () => ({ runGoalLoop: others }));
vi.mock('../src/kernel/scheduled/content.js', () => ({
  runRoundtableContentGeneration: others, runDispatchContentGeneration: others, runColumnContentGeneration: others,
}));
vi.mock('../src/kernel/scheduled/escalation.js', () => ({ runAgendaEscalation: vi.fn(async () => []) }));
vi.mock('../src/kernel/scheduled/reflection.js', () => ({ runMemoryReflectionCycle: others, runOperatorLogCycle: others }));
vi.mock('../src/kernel/scheduled/curiosity.js', () => ({ runCuriosityCycle: others }));
vi.mock('../src/kernel/scheduled/dreaming.js', () => ({ runDreamingCycle: others }));
vi.mock('../src/kernel/scheduled/product-health.js', () => ({ runProductHealthSweep: others }));
vi.mock('../src/kernel/scheduled/issue-watcher.js', () => ({ runIssueWatcher: others }));
vi.mock('../src/kernel/scheduled/ci-watcher.js', () => ({ runCiWatcher: others }));
vi.mock('../src/kernel/scheduled/digest.js', () => ({ runDailyDigest: others }));
vi.mock('../src/kernel/scheduled/argus-notify.js', () => ({ runArgusNotifications: others }));
vi.mock('../src/kernel/scheduled/argus-heartbeat.js', () => ({ runArgusHeartbeat: others }));
vi.mock('../src/kernel/scheduled/cognitive-metrics.js', () => ({ runCognitiveMetrics: others }));
vi.mock('../src/kernel/scheduled/argus-analytics.js', () => ({ runArgusAnalytics: others }));
vi.mock('../src/kernel/scheduled/pr-ready.js', () => ({ runPrReadyFlag: others }));
vi.mock('../src/kernel/scheduled/feed-watcher.js', () => ({ runFeedWatcher: others }));
vi.mock('../src/kernel/scheduled/cost-report.js', () => ({ runCostReport: others }));
vi.mock('../src/kernel/scheduled/content-drip.js', () => ({ runContentDrip: others }));
vi.mock('../src/kernel/scheduled/agent-dispatch.js', () => ({ runAgentDispatch: others }));
vi.mock('../src/kernel/scheduled/conversation-facts.js', () => ({ runConversationFactExtraction: others }));
vi.mock('../src/kernel/scheduled/entropy.js', () => ({ runEntropyDetection: others }));
vi.mock('../src/kernel/scheduled/social-engage.js', () => ({ runSocialEngagement: others }));
vi.mock('../src/kernel/scheduled/dev-activity.js', () => ({ runDevActivity: others }));
vi.mock('../src/kernel/scheduled/issue-proposer.js', () => ({ runIssueProposer: others }));

import { createAegisApp } from '../src/core.js';
import { operatorConfig } from '../src/operator/index.js';
import type { EdgeEnv } from '../src/kernel/dispatch.js';
import { enqueueEvent, type AgentEvent } from '../src/kernel/events.js';
import { drainOnce, type BatchHandler, type RunContext } from '../src/kernel/runner.js';
import { runScheduledTask, runScheduledTasks } from '../src/kernel/scheduled/index.js';
import { runInboxProcessor } from '../src/kernel/scheduled/inbox-processor.js';
import { createTimer, fireDueTimers } from '../src/kernel/timers.js';
import {
  createInboxForwardTask, forwardInboxMessages, withScheduledEvents, SCHEDULED_TASK_EVENT,
} from '../src/kernel/scheduled-events.js';

const SCHEMA = readFileSync(fileURLToPath(new URL('../schema.sql', import.meta.url)), 'utf8');
const DOCS = readFileSync(fileURLToPath(new URL('../../docs/agent-events.md', import.meta.url)), 'utf8').replace(/\r/g, '');
// Not in schema.sql; the columns docs/agent-events.md asks for.
const INBOX = `CREATE TABLE agent_inbox (id TEXT PRIMARY KEY, sender TEXT, recipient TEXT, channel TEXT, msg_type TEXT,
  subject TEXT, body TEXT, created_at TEXT DEFAULT (datetime('now')), acked_at TEXT);`;

let db: ReturnType<typeof createSqliteD1>;
const env = () => ({ db } as unknown as EdgeEnv);
const inner = vi.fn<BatchHandler>();
const drain = (tasks: string[] = ['board-sync']) => drainOnce(db, withScheduledEvents<[]>({ env, tasks }, inner));
const query = (sql: string) => db.raw.prepare(sql).all() as Array<Record<string, unknown>>;
const taskNames = () => query('SELECT task_name FROM task_runs ORDER BY id').map((r) => r.task_name);
const replies = () => query("SELECT * FROM agent_inbox WHERE sender = 'aegis'");
const unread = () => query("SELECT id FROM agent_inbox WHERE acked_at IS NULL AND recipient IN ('aegis', 'all') ORDER BY id").map((r) => r.id);
const makeReady = () => db.raw.exec("UPDATE agent_events SET available_at = '2020-01-01T00:00:00.000Z'");

async function fire(over: Partial<Parameters<typeof createTimer>[1]> = {}) {
  const dueAt = new Date(Date.now() - 60_000);
  await createTimer(db, { createdBy: 'operator', dueAt, eventKind: SCHEDULED_TASK_EVENT, eventPayload: { task: 'board-sync' }, ...over });
  return fireDueTimers(db);
}
function message(id: string, over: Record<string, string> = {}) {
  const m = { sender: 'peer', recipient: 'aegis', msg_type: 'task_proposal', created_at: '2026-01-01 00:00:00', ...over };
  db.raw.prepare(`INSERT INTO agent_inbox (id, sender, recipient, channel, msg_type, subject, body, created_at)
    VALUES (?, ?, ?, 'ops', ?, 'Upgrade database', 'Please do', ?)`).run(id, m.sender, m.recipient, m.msg_type, m.created_at);
}

beforeEach(() => {
  db = createSqliteD1(SCHEMA + INBOX);
  boardSync.mockReset().mockResolvedValue(undefined);
  others.mockReset().mockResolvedValue(undefined);
  inner.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe('the cycle', () => {
  it('runs every task by default, and skips only the listed ones', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-01T02:00:00.000Z') });
    try {
      await runScheduledTasks(env());
      const all = taskNames();
      expect(all).toEqual(expect.arrayContaining(['inbox', 'board-sync', 'escalation', 'heartbeat']));
      db.raw.exec('DELETE FROM task_runs');
      await runScheduledTasks(env(), { eventTasks: ['board-sync', 'inbox'] });
      expect(taskNames()).toEqual(all.filter((n) => n !== 'board-sync' && n !== 'inbox'));
      expect(boardSync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('createAegisApp passes eventTasks on, and manual runs still work', async () => {
    const aegis = createAegisApp({ operator: operatorConfig, eventTasks: ['board-sync', 'consolidation'] });
    await aegis.runScheduled(env());
    expect(taskNames()).not.toContain('consolidation'); // in the cycle every hour; board-sync only in even hours
    expect(taskNames()).toContain('inbox');
    expect(taskNames()).not.toContain('board-sync');
    expect(await runScheduledTask(env(), 'board-sync')).toMatchObject({ status: 'ok' });
  });

  it.each(['nope', 'escalation', 'heartbeat', 'cost-report'])('refuses %s as an event task, before running anything', async (name) => {
    expect(() => createAegisApp({ operator: operatorConfig, eventTasks: [name] })).toThrow(name);
    expect(() => withScheduledEvents<[]>({ env, tasks: [name] }, inner)).toThrow(name);
    await expect(runScheduledTasks(env(), { eventTasks: [name] })).rejects.toThrow(name);
    expect(taskNames()).toEqual([]);
  });
});

describe('task events', () => {
  it('a timer runs its task once, recorded like a cycle run', async () => {
    await fire();
    expect(boardSync).not.toHaveBeenCalled();
    expect(await drain()).toMatchObject({ claimed: 1, done: 1 });
    expect((await drain()).claimed).toBe(0);
    expect(boardSync).toHaveBeenCalledTimes(1);
    expect(taskNames()).toEqual(['board-sync']);
    expect(inner).not.toHaveBeenCalled();
  });

  it('a task that fails is recorded and not retried', async () => {
    boardSync.mockRejectedValue(new Error('no billing access'));
    await fire();
    expect(await drain()).toMatchObject({ failed: 1, retried: 0 });
    expect(query('SELECT status, error FROM agent_events')).toEqual([{ status: 'failed', error: 'no billing access' }]);
    expect(query('SELECT status FROM task_runs')).toEqual([{ status: 'error' }]);
  });

  it('agent timers can never run a task, even with a forged payload', async () => {
    await fire({ createdBy: 'agent', eventPayload: { task: 'board-sync', timer: { created_by: 'operator' } } });
    expect(await drain()).toMatchObject({ failed: 1 });
    expect(boardSync).not.toHaveBeenCalled();
  });

  it('system timers can run a listed task', async () => {
    await fire({ createdBy: 'system' });
    expect(await drain()).toMatchObject({ done: 1 });
    expect(boardSync).toHaveBeenCalledTimes(1);
  });

  it('tasks that are not listed never run', async () => {
    await fire();
    expect(await drain([])).toMatchObject({ failed: 1 });
    await fire({ eventPayload: null });
    expect(await drain()).toMatchObject({ failed: 1 });
    expect(boardSync).not.toHaveBeenCalled();
  });

  it('an event that is not from a timer goes to the handler', async () => {
    await enqueueEvent(db, {
      source: 'webhook', kind: SCHEDULED_TASK_EVENT, payload: { task: 'board-sync', timer: { created_by: 'operator' } },
    });
    expect(await drain()).toMatchObject({ done: 1 });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(boardSync).not.toHaveBeenCalled();
  });

  it('a handler failure retries only its own events', async () => {
    await fire();
    await enqueueEvent(db, { source: 'chat', kind: 'message' });
    inner.mockRejectedValue(new Error('model down'));
    expect(await drain()).toMatchObject({ claimed: 2, done: 1, retried: 1 });
    expect(inner.mock.calls[0][0].map((e: AgentEvent) => e.source)).toEqual(['chat']);
    expect(query("SELECT error FROM agent_events WHERE source = 'chat'")).toEqual([{ error: 'model down' }]);
    makeReady();
    expect(await drain()).toMatchObject({ claimed: 1, retried: 1 });
    expect(boardSync).toHaveBeenCalledTimes(1);
  });

  it('keeps the outcomes the handler returns', async () => {
    const { id } = await enqueueEvent(db, { source: 'chat', kind: 'message' });
    await fire();
    inner.mockResolvedValue({ [id]: { status: 'deferred', reason: 'waiting' } });
    expect(await drain()).toMatchObject({ deferred: 1, done: 1 });
  });

  it('starts nothing once the lease is lost', async () => {
    const controller = new AbortController();
    controller.abort();
    const event = { id: 'e1', source: 'timer', kind: SCHEDULED_TASK_EVENT, payload: { task: 'board-sync', timer: { created_by: 'system' } } } as AgentEvent;
    const ctx = { principal: 'operator', runId: 'r', signal: controller.signal, renew: async () => 0 } as RunContext;
    const result = await withScheduledEvents<[]>({ env, tasks: ['board-sync'] }, inner)([event], ctx);
    expect(result).toMatchObject({ e1: { status: 'retry' } });
    expect(boardSync).not.toHaveBeenCalled();
  });
});

describe('agent message events', () => {
  it('forwards each unread message to AEGIS once, oldest first', async () => {
    message('new', { created_at: '2026-01-02 00:00:00' });
    message('old');
    message('broadcast', { recipient: 'all', created_at: '2026-01-03 00:00:00' });
    message('other', { recipient: 'codebeast' });
    message('read');
    db.raw.exec("UPDATE agent_inbox SET acked_at = 'x' WHERE id = 'read'");
    expect(await forwardInboxMessages(db, { limit: 1 })).toBe(1);
    expect(query('SELECT source_id FROM agent_events')).toEqual([{ source_id: 'old' }]);
    expect(await forwardInboxMessages(db)).toBe(2);
    expect(await forwardInboxMessages(db)).toBe(0);
    expect(query('SELECT source_id FROM agent_events ORDER BY source_id').map((r) => r.source_id)).toEqual(['broadcast', 'new', 'old']);
    expect(unread()).toEqual(['broadcast', 'new', 'old']);
    await expect(forwardInboxMessages(db, { limit: 0 })).rejects.toThrow('limit');
  });

  it('handles messages oldest first, across batches and past 9', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `z${99 - i}`); // the reverse of id order
    for (const [i, id] of ids.entries()) message(id, { msg_type: 'message', created_at: `2026-01-01 00:00:${10 + i}` });
    await forwardInboxMessages(db);
    const handled: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      await drainOnce(db, async (events) => { handled.push(...events.map((e) => e.sourceId)); }, { batchLimit: 5 });
    }
    expect(handled).toEqual(ids);
  });

  it('reports messages left unread by a failed event, and the documented fix forwards them again', async () => {
    message('a');
    message('peer-only', { recipient: 'codebeast' });
    const notify = vi.fn(async () => {});
    const task = createInboxForwardTask({ notify });
    await task.run(env());
    const noEnv = withScheduledEvents<[]>({ env: () => { throw new Error('bad config'); } }, inner);
    for (let i = 0; i < 3; i++) { await drainOnce(db, noEnv); makeReady(); }
    expect(query('SELECT status, error FROM agent_events')).toEqual([{ status: 'failed', error: 'bad config' }]);
    expect(unread()).toEqual(['a']);

    message('b');
    await expect(task.run(env())).rejects.toThrow('1 agent message(s)');
    expect(notify).toHaveBeenCalledTimes(2); // 'b' was still forwarded

    const sql = /```sql\n(DELETE FROM agent_events[\s\S]*?)```/.exec(DOCS)![1];
    db.raw.exec(sql);
    await task.run(env());
    expect(await drain()).toMatchObject({ claimed: 2, done: 2 });
    expect(unread()).toEqual([]);
    await task.run(env());
  });

  it('handles a message once, even if the hourly task got there first', async () => {
    message('a');
    await forwardInboxMessages(db);
    expect(await drain()).toMatchObject({ done: 1 });
    expect(replies()).toMatchObject([{ recipient: 'peer', channel: 'ops', msg_type: 'message', subject: 'Re: Upgrade database' }]);
    expect(query('SELECT item FROM agent_agenda')).toHaveLength(1);
    expect(unread()).toEqual([]);

    message('b');
    await forwardInboxMessages(db);
    await runInboxProcessor(env());
    db.raw.exec('DELETE FROM agent_agenda'); // or its own dedup would hide a repeat
    expect(await drain()).toMatchObject({ done: 1 });
    expect(query('SELECT item FROM agent_agenda')).toHaveLength(0);
    expect(replies()).toHaveLength(2);
    expect(inner).not.toHaveBeenCalled();
  });

  it('two overlapping runs send one reply', async () => {
    message('a');
    await forwardInboxMessages(db);
    const batch = db.batch.bind(db);
    // The hourly task handles the message just before this run commits its reply.
    vi.spyOn(db, 'batch').mockImplementationOnce(async (statements) => {
      await runInboxProcessor(env());
      return batch(statements);
    });
    expect(await drain()).toMatchObject({ done: 1 });
    expect(replies()).toHaveLength(1);
  });

  it('retries a failure without acking it, then acks it after the last attempt', async () => {
    message('a');
    await forwardInboxMessages(db);
    const broken = vi.spyOn(db, 'batch').mockRejectedValue(new Error('D1 down'));
    for (let attempt = 1; attempt <= 2; attempt++) {
      expect(await drain()).toMatchObject({ retried: 1 });
      expect(unread()).toEqual(['a']);
      makeReady();
    }
    expect(await drain()).toMatchObject({ failed: 1 });
    expect(unread()).toEqual([]);
    expect(query('SELECT status, error FROM agent_events')).toEqual([{ status: 'failed', error: 'D1 down' }]);
    expect(query('SELECT item FROM agent_agenda')).toHaveLength(1);
    broken.mockRestore();
    expect(await forwardInboxMessages(db)).toBe(0);
    expect(replies()).toHaveLength(0);
  });

  it('a reply and its ack commit together', async () => {
    message('a');
    db.raw.exec("CREATE TRIGGER no_ack BEFORE UPDATE ON agent_inbox BEGIN SELECT RAISE(ABORT, 'ack failed'); END");
    await forwardInboxMessages(db);
    expect(await drain()).toMatchObject({ retried: 1 });
    expect(replies()).toHaveLength(0);
    db.raw.exec('DROP TRIGGER no_ack');
    makeReady();
    expect(await drain()).toMatchObject({ done: 1 });
    expect(replies()).toHaveLength(1);
  });

  it('only acks its own broadcasts', async () => {
    message('own', { sender: 'aegis', recipient: 'all' });
    await forwardInboxMessages(db);
    expect(await drain()).toMatchObject({ done: 1 });
    expect(unread()).toEqual([]);
    expect(query('SELECT item FROM agent_agenda')).toHaveLength(0);
  });

  it('the hourly task still acks a message after its first error', async () => {
    message('a');
    vi.spyOn(db, 'batch').mockRejectedValueOnce(new Error('D1 down'));
    await runInboxProcessor(env());
    expect(unread()).toEqual([]);
    expect(replies()).toHaveLength(0);
  });

  it('the forward task notifies the runner only about new messages', async () => {
    const notify = vi.fn(async () => {});
    const task = createInboxForwardTask({ principal: 'ops', notify });
    await task.run(env());
    expect(notify).not.toHaveBeenCalled();
    message('a');
    await task.run(env());
    await task.run(env());
    expect(notify.mock.calls).toEqual([[expect.anything(), 'ops']]);
    expect(query('SELECT principal FROM agent_events')).toEqual([{ principal: 'ops' }]);
  });
});
