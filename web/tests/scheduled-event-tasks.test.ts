// #100 step 5: which core tasks may move from the cycle to timers. Real task
// bodies: a task that checks the clock itself returns early and is recorded as
// 'ok', so on a timer it could silently never run.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSqliteD1 } from './helpers/sqlite-d1.js';
import type { EdgeEnv } from '../src/kernel/dispatch.js';
import { drainOnce } from '../src/kernel/runner.js';
import { createTimer, fireDueTimers } from '../src/kernel/timers.js';
import { assertEventTasks, listCoreScheduledTasks } from '../src/kernel/scheduled/index.js';
import { SCHEDULED_TASK_EVENT, withScheduledEvents } from '../src/kernel/scheduled-events.js';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8').replace(/\r/g, '');
const INDEX = read('../src/kernel/scheduled/index.ts');
const DOCS = read('../../docs/agent-events.md');
const movable = (name: string) => { try { assertEventTasks([name]); return true; } catch { return false; } };

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('tasks that may run from timers', () => {
  it('are exactly those whose file never reads the hour or weekday (and not escalation)', () => {
    const files = new Map<string, string>();
    for (const [, names, file] of INDEX.matchAll(/import \{([^}]+)\} from '\.\/([\w-]+)\.js'/g)) {
      for (const name of names.split(',')) files.set(name.trim(), file);
    }
    const expected: string[] = [];
    const actual: string[] = [];
    for (const { name } of listCoreScheduledTasks()) {
      const fn = new RegExp(`name: '${name}',[^\\n]*?\\b(run[A-Z]\\w+)`).exec(INDEX)?.[1];
      const file = files.get(fn ?? '');
      expect(file, name).toBeTruthy();
      const readsClock = /\.get(UTC)?(Hours|Day)\(/.test(read(`../src/kernel/scheduled/${file}.ts`));
      if (!readsClock && name !== 'escalation') expected.push(name);
      if (movable(name)) actual.push(name);
    }
    expect(actual).toEqual(expected);
    expect(actual).toEqual(expect.arrayContaining(['inbox', 'board-sync']));
    expect(actual).not.toContain('cost-report');
  });

  it('the docs list every task that must stay in the cycle', () => {
    const start = DOCS.indexOf('**Tasks that must stay in the cycle:**');
    const section = DOCS.slice(start, DOCS.indexOf('- **Timing:**', start));
    const listed = [...section.matchAll(/`([a-z]+(?:-[a-z]+)*)`/g)].map((m) => m[1]).filter((n) => n !== 'ok');
    expect(listed.sort()).toEqual(listCoreScheduledTasks().map((t) => t.name).filter((n) => !movable(n)).sort());
  });

  it('the documented timer reaches the real task at every hour of the week', async () => {
    const [, dueAt, rrule, task] = /dueAt: new Date\('([^']+)'\), rrule: '([^']+)',\n[^\n]*task: '([^']+)'/.exec(DOCS)!;
    expect(DOCS).toContain(`TIMER_TASKS = ['${task}']`);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = vi.fn(async () => new Response('{}', { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    const db = createSqliteD1(read('../schema.sql'));
    const env = () => ({ db, githubToken: 't', githubRepo: 'o/r' } as unknown as EdgeEnv);
    const first = Date.parse(dueAt);
    // Start one timer on the documented hour and one an hour later, to cover odd hours too.
    for (const offset of [0, 1]) {
      await createTimer(db, {
        createdBy: 'operator', dueAt: new Date(first + offset * 3_600_000), rrule,
        eventKind: SCHEDULED_TASK_EVENT, eventPayload: { task },
      });
    }
    vi.useFakeTimers({ toFake: ['Date'] });
    for (let hour = 0; hour < 24 * 7; hour++) {
      vi.setSystemTime(first + hour * 3_600_000 + 5_000);
      await fireDueTimers(db);
      fetchMock.mockClear();
      expect((await drainOnce(db, withScheduledEvents<[]>({ env, tasks: [task] }, async () => undefined))).claimed).toBe(1);
      expect(fetchMock.mock.calls.length, new Date().toISOString()).toBeGreaterThan(0);
    }
  });
});
