// Memory services answer recall() with a list or with { fragments: [...] }. AEGIS assumed a list, so
// when the service switched, /api/message failed and most other reads silently came back empty.

import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAllMemoryForContext, getMemoryEntries, searchMemoryByKeywords } from '../src/kernel/memory-adapter.js';
import { MemoryFormatError, checkMemoryRead, recallFragments } from '../src/kernel/memory-recall.js';
import { landingPage } from '../src/landing.js';
import { health } from '../src/routes/health.js';
import { messages } from '../src/routes/messages.js';
import type { MemoryServiceBinding } from '../src/types.js';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const FACT = 'The operator keeps bees';
const fragment = { id: 'f1', topic: 'hobbies', content: FACT, confidence: 0.9, lifecycle: 'core', strength: 1 };

const binding = (recall: (...args: any[]) => unknown) => ({
  recall: vi.fn(async (...args: unknown[]) => recall(...args)),
  health: async () => ({ active_fragments: 1 }),
}) as unknown as MemoryServiceBinding & { recall: ReturnType<typeof vi.fn> };

const formats: Array<[string, unknown]> = [
  ['a list', [fragment]],
  ['an object with fragments', { fragments: [fragment], searched: ['d1_like'], result_count: 1 }],
];
const unknownFormats: Array<[string, unknown]> = [
  ['a renamed key', { items: [{ content: 'private fact' }] }],
  ['fragments that are not a list', { fragments: 'private fact' }],
  ['null', null],
  ['undefined', undefined],
  ['a string', 'private fact'],
];

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => { errors = vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const logged = () => errors.mock.calls.flat().map(String).join('\n');

describe.each(formats)('when recall returns %s', (_name, value) => {
  it('memory reads return the memories', async () => {
    const mem = binding(() => value);
    expect(await recallFragments(mem, 'aegis', {})).toEqual([fragment]);
    expect((await searchMemoryByKeywords(mem, 'bees')).map((m) => m.fact)).toEqual([FACT]);
    expect(await getMemoryEntries(mem)).toEqual([fragment]);
    expect((await getAllMemoryForContext(mem, 'bees')).text).toContain(FACT);
    expect(errors).not.toHaveBeenCalled();
  });

  it('/api/message answers, with the memories in the prompt', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    const run = vi.fn(async (_model: string, _input: unknown) => ({ response: 'hello there' }));
    const waiting: Promise<unknown>[] = [];
    const res = await new Hono().route('/', messages).request('/api/message', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'What do I keep?', executor: 'gpt_oss' }),
    }, {
      DB: createSqliteD1(SCHEMA), AI: { run }, MEMORY: binding(() => value),
      ANTHROPIC_API_KEY: '', GROQ_API_KEY: '', BIZOPS_TOKEN: '',
    }, { waitUntil: (p: Promise<unknown>) => { waiting.push(p.catch(() => {})); }, passThroughOnException() {}, props: {} } as unknown as ExecutionContext);
    const reply = (await res.json()) as { message: { content: string } };
    await Promise.all(waiting);
    expect(reply.message.content).toBe('hello there');
    expect(run.mock.calls.some(([, input]) => JSON.stringify(input).includes(FACT))).toBe(true);
  });
});

describe('when recall fails', () => {
  it.each(unknownFormats)('rejects and logs %s, without logging its contents', async (_name, value) => {
    await expect(recallFragments(binding(() => value), 'aegis', {})).rejects.toThrow(MemoryFormatError);
    expect(logged()).toContain('unknown recall format');
    expect(logged()).not.toContain('private fact');
  });

  it('says how many keys it got, not their names', async () => {
    await expect(recallFragments(binding(() => ({ 'private fact': 1 })), 'aegis', {})).rejects.toThrow('object with 1 keys');
    expect(logged()).not.toContain('private fact');
  });

  it('logs and rethrows an error from the service', async () => {
    await expect(recallFragments(binding(() => { throw new Error('rpc down'); }), 'aegis', {})).rejects.toThrow('rpc down');
    expect(logged()).toContain('rpc down');
  });

  it('prompts are still built, without memories', async () => {
    expect(await getAllMemoryForContext(binding(() => ({ items: [] })), 'bees')).toEqual({ text: '', ids: [] });
  });
});

describe('/health', () => {
  const get = (mem: unknown, accept = 'application/json') =>
    new Hono().route('/', health).request('/health', { headers: { accept } }, { DB: createSqliteD1(SCHEMA), MEMORY: mem });
  const json = async (mem: unknown) => {
    const res = await get(mem);
    const body = (await res.json()) as { status: string; memory: unknown };
    return { http: res.status, status: body.status, memory: body.memory };
  };

  it.each(formats)('is ok when recall returns %s', async (_name, value) => {
    expect(await json(binding(() => value))).toEqual({ http: 200, status: 'ok', memory: { status: 'ok' } });
  });

  it('is degraded, still with HTTP 200, when the format is unknown', async () => {
    expect(await json(binding(() => ({ items: [] })))).toEqual({
      http: 200, status: 'degraded', memory: { status: 'error', reason: 'unknown_format' },
    });
  });

  it('is degraded when the service throws, without showing the error', async () => {
    const res = await get(binding(() => { throw new Error('secret detail'); }));
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ status: 'degraded', memory: { status: 'error', reason: 'unavailable' } });
    expect(text).not.toContain('secret detail');
  });

  it('is ok when no memory service is configured', async () => {
    expect(await json(undefined)).toEqual({ http: 200, status: 'ok', memory: { status: 'not_configured' } });
  });

  it('looks up one ID that does not exist, so no memory is touched', async () => {
    const mem = binding(() => []);
    await json(mem);
    expect(mem.recall.mock.calls).toEqual([['aegis', { id: 'health-check-does-not-exist', limit: 1 }]]);
  });

  it('shows the failure on the HTML page', async () => {
    expect(await (await get(binding(() => ({ items: [] })), 'text/html')).text()).toContain('MEMORY READS FAILING');
    expect(await (await get(binding(() => []), 'text/html')).text()).not.toContain('MEMORY READS FAILING');
  });

  const never = () => new Promise<never>(() => {});
  it.each([
    ['the memory service never answers', never, 'MEMORY READS FAILING'],
    ['only the memory count never answers', () => [], 'ALL SYSTEMS NOMINAL'],
  ])('still serves the HTML page when %s', async (_name, recall, banner) => {
    vi.useFakeTimers();
    const mem = Object.assign(binding(recall), { health: never });
    const page = get(mem, 'text/html');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await (await page).text()).toContain(banner);
  });

  it.each([
    ['ok', () => [], 'Online'],
    ['degraded', () => ({ items: [] }), 'Degraded'],
  ])('/about shows its live numbers when the status is %s', async (_name, recall, label) => {
    const body = await (await get(binding(recall))).json();
    const nodes: Record<string, { textContent: string; classList: { add(): void } }> = {};
    const document = {
      getElementById: (id: string) => (nodes[id] ??= { textContent: '', classList: { add() {} } }),
      querySelectorAll: () => [],
    };
    const script = [...landingPage().matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((code) => code.includes('/health'))!;
    const observer = class { observe() {} unobserve() {} };
    new Function('fetch', 'document', 'IntersectionObserver', 'window', script)(
      async () => ({ json: async () => body }), document, observer, { addEventListener() {} });
    await vi.waitFor(() => expect(nodes['ls-status']?.textContent).toBe(label));
    expect(nodes['ls-version'].textContent).toMatch(/^\d+\.\d+\.\d+$/);
    expect(nodes['ls-learned'].textContent).toBe('0');
  });

  it('gives up on a service that never answers', async () => {
    vi.useFakeTimers();
    const result = checkMemoryRead(binding(() => new Promise(() => {})), 'aegis');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await result).toEqual({ status: 'error', reason: 'timeout' });
    expect(logged()).toContain('timed out');
  });
});
