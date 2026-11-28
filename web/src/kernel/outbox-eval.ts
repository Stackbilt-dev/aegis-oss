// Outbox eval: replay a recorded event log through a handler and report what
// it would have sent. Uses the same buffering as withOutbox(), writes nothing
// to the outbox, and sends nothing. The handler itself still runs, so give it
// stubbed tools.

import type { AgentEvent } from './events.js';
import { collectRun, type BufferedMessage, type OutboxHandler } from './outbox.js';

/** A message a run should send. Omitted fields match anything. */
export interface ExpectedMessage {
  eventId?: string;
  channel?: string;
  recipient?: string;
  /** Text the body must contain, ignoring case. */
  contains?: string;
}

export interface OutboxEvalCase {
  name: string;
  /** One run's batch. Only id, source, kind and payload matter to most handlers; the rest is filled in. */
  events: Array<Pick<AgentEvent, 'id' | 'source' | 'kind'> & Partial<AgentEvent>>;
  /** An empty list means the run should stay silent. */
  expect: ExpectedMessage[];
}

export interface OutboxEvalResult {
  name: string;
  sent: number;
  unnecessary: BufferedMessage[];
  missed: ExpectedMessage[];
  /** Set when the handler threw; everything expected then counts as missed. */
  error?: string;
}

export interface OutboxEvalReport {
  runs: number;
  sent: number;
  unnecessary: number;
  missed: number;
  errors: number;
  cases: OutboxEvalResult[];
}

function matches(message: BufferedMessage, expected: ExpectedMessage): boolean {
  return (expected.eventId === undefined || expected.eventId === message.eventId)
    && (expected.channel === undefined || expected.channel === message.channel)
    && (expected.recipient === undefined || expected.recipient === message.recipient)
    && (expected.contains === undefined || message.body.toLowerCase().includes(expected.contains.toLowerCase()));
}

/**
 * Pair messages with expectations one to one, as many as possible (augmenting
 * paths), so a broad expectation can't use up the only match for a narrow one.
 */
function pair(messages: BufferedMessage[], expected: ExpectedMessage[]): Map<number, number> {
  const byMessage = new Map<number, number>();
  const assign = (e: number, tried: Set<number>): boolean => {
    for (let m = 0; m < messages.length; m++) {
      if (tried.has(m) || !matches(messages[m], expected[e])) continue;
      tried.add(m);
      const holder = byMessage.get(m);
      if (holder === undefined || assign(holder, tried)) {
        byMessage.set(m, e);
        return true;
      }
    }
    return false;
  };
  for (let e = 0; e < expected.length; e++) assign(e, new Set());
  return byMessage;
}

export async function evaluateOutbox<A extends unknown[]>(
  handler: OutboxHandler<A>, cases: OutboxEvalCase[], ...args: A
): Promise<OutboxEvalReport> {
  const report: OutboxEvalReport = { runs: 0, sent: 0, unnecessary: 0, missed: 0, errors: 0, cases: [] };
  for (const testCase of cases) {
    const at = '1970-01-01T00:00:00.000Z';
    const events = testCase.events.map((event): AgentEvent => ({
      principal: 'operator', sourceId: null, payload: {}, status: 'claimed', attempts: 1, maxAttempts: 3,
      claimId: 'eval', claimedAt: at, leaseUntil: null, availableAt: at, runId: null, error: null, deferReason: null,
      createdAt: at, updatedAt: at, ...event,
    }));
    let messages: BufferedMessage[] = [];
    let error: string | undefined;
    try {
      ({ messages } = await collectRun(handler, events, {
        principal: events[0]?.principal ?? 'operator',
        runId: `eval-${report.runs + 1}`,
        signal: new AbortController().signal,
        renew: async () => events.length,
      }, args));
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const paired = pair(messages, testCase.expect);
    const met = new Set(paired.values());
    const result: OutboxEvalResult = {
      name: testCase.name,
      sent: messages.length,
      unnecessary: messages.filter((_, i) => !paired.has(i)),
      missed: testCase.expect.filter((_, i) => !met.has(i)),
      ...(error === undefined ? {} : { error }),
    };
    report.runs++;
    report.sent += result.sent;
    report.unnecessary += result.unnecessary.length;
    report.missed += result.missed.length;
    if (error !== undefined) report.errors++;
    report.cases.push(result);
  }
  return report;
}
