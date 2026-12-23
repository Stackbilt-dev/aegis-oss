import { expect, it, vi } from 'vitest';
import type { EdgeEnv } from '../src/kernel/dispatch.js';
import { gatherCuriosityTopics } from '../src/kernel/scheduled/curiosity.js';

const wiki = { id: 'w', title: 'Router [aegis] · chunk 1', text: 'Wiki', score: 0.9, notebook_title: 'AEGIS Wiki' };
const fact = { id: 'f', title: 'Facts · chunk 1', text: 'Topic: documented', score: 0.8, notebook_title: 'Infrastructure' };
const session = { id: 's', title: 'session', text: 'Talk', score: 0.6, notebook_title: 'session_history' };

function envWith(answers: Record<string, Response>) {
  const statement = { bind: () => statement, all: async () => ({ results: [] }), first: async () => null };
  const fetch = vi.fn(async (_url: string, init: RequestInit) => answers[JSON.parse(String(init.body)).query]);
  const env = {
    db: { prepare: () => statement },
    memoryBinding: {
      stats: async () => ({ topics: Object.keys(answers).map((topic) => ({ topic, count: 1 })) }),
      recall: async () => [],
    },
    mindspringFetcher: { fetch },
    mindspringToken: 'token',
  };
  return { env: env as unknown as EdgeEnv, fetch };
}

it('counts archived sessions, not wiki pages or stored facts, as a consolidation gap', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const { env, fetch } = envWith({
    documented: Response.json({ results: [wiki, fact] }),
    discussed: Response.json({ results: [wiki, ...Array(7).fill(session)] }),
    failing: Response.json({ error: 'Search failed' }, { status: 500 }),
  });

  const gaps = (await gatherCuriosityTopics(env)).filter((c) => c.source === 'conversation_gap');

  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fetch.mock.calls[0][1].signal).toBe(timeout.mock.results[0].value);
  expect(timeout).toHaveBeenCalledWith(1500);
  expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({ query: 'documented', limit: 50, threshold: 0.5 });
  expect(gaps).toHaveLength(1);
  expect(gaps[0].topic).toContain('"discussed"');
  expect(gaps[0].reason).toContain('5 MindSpring matches');
  expect(warn).toHaveBeenCalledWith('[curiosity] MindSpring search failed:', 'HTTP 500');
  vi.restoreAllMocks();
});
