// Long conversations must use the latest messages. The queries ordered by created_at ASC with a
// LIMIT, which keeps the oldest. Runs the real SQL on SQLite with schema.sql.

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getConversationHistory } from '../src/kernel/memory/episodic.js';
import { runConversationFactExtraction } from '../src/kernel/scheduled/conversation-facts.js';
import { fetchConversationThreads } from '../src/kernel/scheduled/dreaming/facts.js';
import type { EdgeEnv } from '../src/kernel/dispatch.js';
import { messages as messageRoutes } from '../src/routes/messages.js';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const ID = 'conv-1';

/** m1. (user), m2. (assistant), m3. (user)… one second apart up to now, or all in the same second. */
function conversation(count: number, sameSecond = false) {
  const db = createSqliteD1(SCHEMA);
  db.raw.prepare("INSERT INTO conversations (id, title) VALUES (?, 't')").run(ID);
  const insert = db.raw.prepare(
    "INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, datetime('now', ?))",
  );
  // Ids run backwards, so ordering by id would be wrong.
  for (let n = 1; n <= count; n++) {
    insert.run(`id-${1000 - n}`, ID, n % 2 ? 'user' : 'assistant', `m${n}.`, `-${sameSecond ? 1 : count - n + 1} seconds`);
  }
  return db;
}
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `m${from + i}.`);
const contents = (messages: Array<{ content: string }>) => messages.map((m) => m.content);
const mentioned = (text: string) => text.match(/\bm\d+\.|NEWQ/g) ?? [];

afterEach(() => vi.unstubAllGlobals());

describe.each([['at different times', false], ['in the same second', true]])('messages saved %s', (_when, sameSecond) => {
  it('getConversationHistory returns the latest, oldest first', async () => {
    expect(contents(await getConversationHistory(conversation(31, sameSecond), ID, 5))).toEqual(range(27, 31));
  });

  it('dreaming reads the latest 40 messages of a thread', async () => {
    const threads = await fetchConversationThreads({ db: conversation(70, sameSecond) } as unknown as EdgeEnv);
    expect(threads).toHaveLength(1);
    expect(mentioned(threads[0])).toEqual(range(31, 70));
  });

  it('fact extraction reads a thread in order', async () => {
    const run = vi.fn(async () => ({ response: '[]' }));
    const db = conversation(10, sameSecond);
    db.raw.exec("INSERT INTO web_events (event_id, received_at) VALUES ('conversation_facts_watermark', datetime('now', '-3 hours'))");
    await runConversationFactExtraction({ db, ai: { run }, memoryBinding: {} } as unknown as EdgeEnv);
    expect(run).toHaveBeenCalled();
    expect(mentioned(JSON.stringify(run.mock.calls[0]))).toEqual(range(1, 10));
  });
});

describe('getConversationHistory', () => {
  it('starts at a user message when the window begins mid-turn', async () => {
    expect(contents(await getConversationHistory(conversation(31), ID, 4))).toEqual(range(29, 31));
  });

  it('returns a short conversation whole, and nothing for an unknown one', async () => {
    const db = conversation(3);
    expect(contents(await getConversationHistory(db, ID, 20))).toEqual(range(1, 3));
    expect(await getConversationHistory(db, 'other', 20)).toEqual([]);
  });
});

it('/api/message answers from the latest turns, with the new message sent once', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
  const DB = conversation(30);
  const prompts: string[] = [];
  const AI = {
    run: async (_model: string, input: unknown) => {
      prompts.push(JSON.stringify(input));
      return { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 }, response: 'ok' };
    },
  };
  const res = await messageRoutes.request('/api/message', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'NEWQ', conversationId: ID }),
  }, { DB, AI }, { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext);
  expect(res.status).toBe(200);
  const [classify, answer] = prompts.map(mentioned);
  // The router's context includes the saved new message, then it adds the message to classify.
  expect(classify).toEqual([...range(29, 30), 'NEWQ', 'NEWQ']);
  expect(answer).toEqual([...range(23, 30), 'NEWQ']);
});
