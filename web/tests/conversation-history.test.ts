// Long conversations must use the latest messages. The queries ordered by created_at ASC with a
// LIMIT, which keeps the oldest. Runs the real SQL on SQLite with schema.sql.

import { readFileSync } from 'node:fs';
import { defaultCircuitBreakerManager } from '@stackbilt/llm-providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeClaudeChat } from '../src/claude.js';
import { getConversationHistory, startWithUser } from '../src/kernel/memory/episodic.js';
import { executeGptOss } from '../src/kernel/executors/workers-ai.js';
import { runConversationFactExtraction } from '../src/kernel/scheduled/conversation-facts.js';
import { extractFacts, fetchConversationThreads, fitThreads } from '../src/kernel/scheduled/dreaming/facts.js';
import { extractPersonaDimensions } from '../src/kernel/scheduled/dreaming/persona.js';
import type { EdgeEnv } from '../src/kernel/dispatch.js';
import { createIntent } from '../src/kernel/dispatch.js';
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

/** Answers Anthropic requests and records the messages sent. Anything else fails. */
function fakeAnthropic() {
  const seen: Array<Array<{ role: string; content: string }>> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url instanceof Request ? url.url : url).includes('/v1/messages')) throw new Error('offline');
    seen.push(JSON.parse(String(init?.body)).messages);
    return Response.json({ id: 'msg', type: 'message', role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
  }));
  return seen;
}
const text = (content: unknown) => typeof content === 'string' ? content : (content as Array<{ text: string }>).map((b) => b.text).join('');
const START = '(Start of the available conversation history.)';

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
  it('keeps an assistant message at the start of the window', async () => {
    expect(contents(await getConversationHistory(conversation(31), ID, 4))).toEqual(range(28, 31));
  });

  it('returns a short conversation whole, and nothing for an unknown one', async () => {
    const db = conversation(3);
    expect(contents(await getConversationHistory(db, ID, 20))).toEqual(range(1, 3));
    expect(await getConversationHistory(db, 'other', 20)).toEqual([]);
  });
});

describe('a history that starts with an assistant message', () => {
  it('startWithUser adds a user line only then', () => {
    const user = { role: 'user' as const, content: 'u' };
    const assistant = { role: 'assistant' as const, content: 'a' };
    expect(startWithUser([assistant, user])).toEqual([{ role: 'user', content: START }, assistant, user]);
    expect(startWithUser([user, assistant])).toEqual([user, assistant]);
    expect(startWithUser([])).toEqual([]);
  });

  it('Claude still gets the message the user is replying to', async () => {
    const seen = fakeAnthropic();
    const db = createSqliteD1(SCHEMA);
    db.raw.exec("INSERT INTO conversations (id, title) VALUES ('conv-1', 't'); INSERT INTO messages (id, conversation_id, role, content) VALUES ('1', 'conv-1', 'assistant', 'Shall I?'), ('2', 'conv-1', 'user', 'yes')");
    await executeClaudeChat({ apiKey: 'sk-ant-test', model: 'claude-sonnet-4-6-20250618', db, channel: 'web', conversationId: ID, mcpClient: { listTools: async () => [], toAnthropicTools: () => [] } } as unknown as Parameters<typeof executeClaudeChat>[0], 'yes');
    expect(seen).toHaveLength(1);
    expect(seen[0].map((m) => [m.role, text(m.content)])).toEqual([['user', START], ['assistant', 'Shall I?'], ['user', 'yes']]);
  });
});

describe('gpt-oss history', () => {
  const MODEL = '@cf/openai/gpt-oss-120b';
  const ask = (run: (model: string, input: { messages: Array<{ role: string; content: string }> }) => Promise<unknown>, count = 31) =>
    executeGptOss(createIntent(ID, 'NEWQ'), {
      db: conversation(count), ai: { run }, gptOssModel: MODEL,
      anthropicApiKey: 'sk-ant-test', anthropicBaseUrl: 'https://api.anthropic.com', groqApiKey: '', bizopsToken: '',
    } as unknown as EdgeEnv);
  const turns = (messages: Array<{ role: string; content: unknown }>) =>
    messages.filter((m) => m.role !== 'system').map((m) => [m.role, mentioned(text(m.content))[0] ?? text(m.content)]);
  // The window is m22.-m31.; m31. is from the user and is replaced by the new message.
  const expected = [
    ['user', START],
    ...range(22, 30).map((m, i) => [i % 2 ? 'user' : 'assistant', m]),
    ['user', 'NEWQ'],
  ];
  const reset = () => defaultCircuitBreakerManager.reset('cloudflare');
  beforeEach(reset);
  afterEach(reset);

  it('starts with a user message when one Workers AI failure diverts the next request to Claude', async () => {
    const seen = fakeAnthropic();
    const run = vi.fn(async () => { throw new Error('Workers AI is down'); });
    await expect(ask(run)).rejects.toThrow('Workers AI is down');
    expect(seen).toHaveLength(0);
    // After a failure the breaker diverts a random share of requests. Pick this one.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.999);
    await ask(run).finally(() => random.mockRestore());
    expect(run).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
    expect(turns(seen[0])).toEqual(expected);
  });

  it('starts with a user message when an open circuit breaker moves the request to Claude', async () => {
    const seen = fakeAnthropic();
    const breaker = defaultCircuitBreakerManager.getBreaker('cloudflare');
    breaker.forceOpen();
    const run = vi.fn(async () => ({ response: 'unused' }));
    await ask(run);
    expect(run).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
    expect(turns(seen[0])).toEqual(expected);
  });

  it('adds nothing when the history already starts with a user message', async () => {
    const run = vi.fn(async (_model: string, _input: { messages: Array<{ role: string; content: string }> }) => ({ response: 'ok' }));
    await ask(run, 3);
    expect(turns(run.mock.calls[0][1].messages)).toEqual([['user', 'm1.'], ['assistant', 'm2.'], ['user', 'NEWQ']]);
  });
});

describe('threads too long for the prompt', () => {
  const thread = (id: string, count: number, size: number) =>
    `--- Thread ${id} ---\n${Array.from({ length: count }, (_, i) => `User: ${id}${i + 1}. ${'x'.repeat(size)}`).join('\n')}`;

  it('changes nothing that fits', () => {
    const blocks = [thread('a', 2, 10), '--- CC Session s ---\nSummary: x'];
    expect(fitThreads(blocks, 1000)).toBe(blocks.join('\n\n'));
    expect(fitThreads([], 1000)).toBe('');
  });

  it('keeps short blocks whole, the newest messages of long ones, and the start of a digest', () => {
    const digest = `--- CC Session s ---\nSummary: done ${'y'.repeat(9000)}`;
    const out = fitThreads([thread('a', 40, 300), thread('b', 2, 10), digest, thread('c', 40, 300)], 5000);
    expect(out.length).toBeLessThanOrEqual(5000);
    expect(out).toContain(thread('b', 2, 10));
    expect(out).toContain('Summary: done');
    for (const id of ['a', 'c']) {
      expect(out).toContain(`--- Thread ${id} ---\n(Earlier messages cut.)`);
      expect(out).toContain(`User: ${id}40. `);
      expect(out).not.toContain(`User: ${id}1. `);
    }
  });

  const wordy = () => {
    const db = conversation(70);
    db.raw.exec("UPDATE messages SET content = content || ' ' || printf('%.*c', 1500, 'x')");
    db.raw.exec("INSERT INTO web_events (event_id, received_at) VALUES ('conversation_facts_watermark', datetime('now', '-3 hours'))");
    return db;
  };
  it.each([
    ['dreaming facts', async (env: EdgeEnv) => { await extractFacts(env, await fetchConversationThreads(env)); }],
    ['dreaming persona', async (env: EdgeEnv) => { await extractPersonaDimensions(env, await fetchConversationThreads(env)); }],
    ['conversation facts', async (env: EdgeEnv) => { await runConversationFactExtraction(env); }],
  ])('%s sees the newest message', async (_name, job) => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    const run = vi.fn(async () => ({ response: '{}' }));
    await job({ db: wordy(), ai: { run }, memoryBinding: {} } as unknown as EdgeEnv);
    expect(run).toHaveBeenCalled();
    const seen = mentioned(JSON.stringify(run.mock.calls[0]));
    expect(seen.at(-1)).toBe('m70.');
    expect(seen).not.toContain('m31.');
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
  expect(classify).toEqual([...range(28, 30), 'NEWQ', 'NEWQ']);
  expect(answer).toEqual([...range(22, 30), 'NEWQ']);
});
