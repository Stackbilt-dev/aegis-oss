// Deferred approvals for the always-on run model (#100, step 2).
//
// The deferred unit is one tool call, not the session. A run that wants to
// make a call it may not make on its own:
//   1. calls requestApproval() with the exact tool name and input, and
//      returns approvalOutcome() for the event it was handling, which parks
//      that event as 'deferred';
//   2. the operator approves or denies it with decideApproval() (REST: the
//      routes in routes/approvals.ts; MCP: APPROVAL_OPERATOR_TOOLS);
//   3. on approve, an 'approval' event goes to the inbox. withApprovals()
//      takes it, runs that one tool with the stored input (never input from
//      the event), and enqueues a 'tool_result' event;
//      on deny or expiry, the 'tool_result' event (a refusal) is enqueued
//      directly and nothing runs;
//   4. a fresh run handles the 'tool_result' event with the outcome in
//      context. Nothing is resumed mid-loop.
//
// Guarantees:
// - A token is decided once. The decision is a compare-and-set on
//   status = 'pending' and expires_at > now, in the same db.batch() as the
//   event it produces, so a reused or expired token changes nothing.
// - The approved call runs at most once. The executor moves the approval from
//   'approved' to 'executing' before calling the tool. If a run dies mid-call,
//   the retry finds 'executing', does not call the tool again, and reports
//   "outcome unknown" instead.
// - Every request ends in exactly one tool_result event (executed, failed,
//   denied or expired), deduped on sourceId "<token>:result". A request whose
//   approval event failed for good gets its result from the expireApprovals()
//   sweep, so run createApprovalExpiryTask() for this to hold.
//
// The agenda item a request writes is a notification only. Resolving or
// dismissing it (by hand, by the agent's agenda tool, or by dreaming's agenda
// triage) never approves anything; only decideApproval() does. It uses the
// "[APPROVAL NEEDED]" prefix, not "[PROPOSED ACTION]", so it isn't offered as
// something to "approve N" in chat.
//
// Nothing in core requests approvals or runs approved tools on its own. Wire
// withApprovals() into your runner handler and mount createApprovalRoutes().

import {
  MAX_EVENT_PAYLOAD_BYTES,
  normalizePrincipal,
  type AgentEvent,
} from './events.js';
import type { RunContext, RunOutcome } from './runner.js';

export type ApprovalStatus = 'pending' | 'approved' | 'executing' | 'executed' | 'failed' | 'denied' | 'expired';
export type ApprovalDecision = 'approve' | 'deny';

export interface AgentApproval {
  token: string;
  principal: string;
  eventId: string;
  runId: string | null;
  toolName: string;
  toolInput: unknown;
  summary: string;
  agendaId: number | null;
  status: ApprovalStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  note: string | null;
  expiresAt: string;
  result: unknown;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Payload of the 'tool_result' event every approval request ends in. */
export interface ApprovalToolResult {
  token: string;
  /** The event whose run asked for approval (now 'done'). */
  eventId: string;
  tool: string;
  input: unknown;
  summary: string;
  /** executed: the tool ran and returned `result`. failed: it threw, had no executor, or was interrupted (`error`). */
  status: 'executed' | 'failed' | 'denied' | 'expired';
  result?: unknown;
  error?: string;
  /** The operator's note, if any. */
  note?: string | null;
  decidedBy?: string | null;
}

export const APPROVAL_SOURCE = 'approval';
export const APPROVAL_EVENT_KIND = 'approval';
export const TOOL_RESULT_EVENT_KIND = 'tool_result';
export const APPROVAL_AGENDA_PREFIX = '[APPROVAL NEEDED]';
export const DEFAULT_APPROVAL_TTL_MS = 7 * 86_400_000;
export const MAX_APPROVAL_TTL_MS = 30 * 86_400_000;
const MIN_APPROVAL_TTL_MS = 60_000;
export const MAX_TOOL_INPUT_BYTES = 64 * 1024;
export const MAX_TOOL_RESULT_BYTES = 64 * 1024;
const MAX_TEXT_CHARS = 2000;
const MAX_ERROR_CHARS = 1000;
/**
 * Claims allowed for the events this module enqueues. Higher than the inbox
 * default: an approval event that fails for good leaves its approval to the
 * stuck-approval sweep in expireApprovals(), which is slower.
 */
const APPROVAL_EVENT_MAX_ATTEMPTS = 20;

interface ApprovalRow {
  id: string;
  principal: string;
  event_id: string;
  run_id: string | null;
  request_key: string;
  tool_name: string;
  tool_input: string;
  summary: string;
  agenda_id: number | null;
  status: ApprovalStatus;
  decided_by: string | null;
  decided_at: string | null;
  note: string | null;
  expires_at: string;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

function parseJson(text: string | null): unknown {
  if (text == null) return null;
  try { return JSON.parse(text); } catch { return text; }
}

function rowToApproval(row: ApprovalRow): AgentApproval {
  return {
    token: row.id,
    principal: row.principal,
    eventId: row.event_id,
    runId: row.run_id,
    toolName: row.tool_name,
    toolInput: parseJson(row.tool_input),
    summary: row.summary,
    agendaId: row.agenda_id,
    status: row.status,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    note: row.note,
    expiresAt: row.expires_at,
    result: parseJson(row.result),
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function requireText(value: unknown, field: string, max = MAX_TEXT_CHARS): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) throw new Error(`approval: ${field} is required`);
  return trimmed.slice(0, max);
}

function optionalText(value: unknown, max = MAX_TEXT_CHARS): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

function jsonWithin(value: unknown, maxBytes: number, field: string): string {
  const text = JSON.stringify(value === undefined ? {} : value);
  if (typeof text !== 'string') throw new Error(`approval: ${field} is not JSON-serialisable`);
  if (new TextEncoder().encode(text).length > maxBytes) throw new Error(`approval: ${field} exceeds ${maxBytes} bytes`);
  return text;
}

function errorText(error: unknown): string {
  return ((error instanceof Error ? error.message : String(error)) || 'unknown error').slice(0, MAX_ERROR_CHARS);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function getRow(db: D1Database, token: string, principal?: string): Promise<ApprovalRow | null> {
  return principal === undefined
    ? db.prepare('SELECT * FROM agent_approvals WHERE id = ?').bind(token).first<ApprovalRow>()
    : db.prepare('SELECT * FROM agent_approvals WHERE id = ? AND principal = ?').bind(token, principal).first<ApprovalRow>();
}

/** One approval by token, optionally scoped to a principal. */
export async function getApproval(db: D1Database, token: string, opts: { principal?: string } = {}): Promise<AgentApproval | null> {
  const principal = opts.principal === undefined ? undefined : normalizePrincipal(opts.principal);
  const row = await getRow(db, token, principal);
  return row ? rowToApproval(row) : null;
}

export async function listApprovals(
  db: D1Database,
  opts: { principal?: string; status?: ApprovalStatus; limit?: number } = {},
): Promise<AgentApproval[]> {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (opts.principal !== undefined) { where.push('principal = ?'); binds.push(normalizePrincipal(opts.principal)); }
  if (opts.status !== undefined) { where.push('status = ?'); binds.push(opts.status); }
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
  const result = await db.prepare(
    `SELECT * FROM agent_approvals ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id LIMIT ?`,
  ).bind(...binds, limit).all<ApprovalRow>();
  return (result.results ?? []).map(rowToApproval);
}

// ─── Statements shared by decide / expire / execute ─────────

/**
 * Insert an inbox event only while the approval is in `guardStatus`, deduped
 * on (principal, 'approval', sourceId). Runs inside a batch after the status
 * change it depends on, so the two commit together or not at all.
 */
function insertEventIf(
  db: D1Database,
  ev: { principal: string; sourceId: string; kind: string; payload: unknown; token: string; guardStatus: ApprovalStatus; now: string },
): D1PreparedStatement {
  let payload = JSON.stringify(ev.payload);
  if (new TextEncoder().encode(payload).length > MAX_EVENT_PAYLOAD_BYTES) {
    // Defensive: input and result are each capped well under the event limit.
    const p = ev.payload as { tool_result?: Record<string, unknown> };
    payload = p.tool_result
      ? JSON.stringify({ tool_result: { ...p.tool_result, input: '[truncated]', result: '[truncated; see the approval row]', truncated: true } })
      : JSON.stringify({ truncated: true });
  }
  return db.prepare(
    `INSERT INTO agent_events (id, principal, source, source_id, kind, payload, status, attempts, max_attempts, available_at, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM agent_approvals WHERE id = ? AND principal = ? AND status = ?)
     ON CONFLICT (principal, source, source_id) DO NOTHING`,
  ).bind(crypto.randomUUID(), ev.principal, APPROVAL_SOURCE, ev.sourceId, ev.kind, payload,
    APPROVAL_EVENT_MAX_ATTEMPTS, ev.now, ev.now, ev.now, ev.token, ev.principal, ev.guardStatus);
}

/**
 * The run that asked is over once none of its approvals are pending: move its
 * deferred event to 'done'. The outcome arrives as a separate tool_result event.
 */
function closeDeferredEvent(db: D1Database, principal: string, eventId: string, now: string): D1PreparedStatement {
  return db.prepare(
    `UPDATE agent_events SET status = 'done', updated_at = ?
      WHERE id = ? AND principal = ? AND status = 'deferred'
        AND defer_reason LIKE 'awaiting approval %'
        AND NOT EXISTS (SELECT 1 FROM agent_approvals WHERE principal = ? AND event_id = ? AND status = 'pending')`,
  ).bind(now, eventId, principal, principal, eventId);
}

function resolveAgenda(db: D1Database, agendaId: number | null, status: 'done' | 'dismissed'): D1PreparedStatement | null {
  if (agendaId == null) return null;
  return db.prepare(
    "UPDATE agent_agenda SET status = ?, resolved_at = datetime('now') WHERE id = ? AND status = 'active'",
  ).bind(status, agendaId);
}

function toolResultPayload(row: ApprovalRow, status: ApprovalToolResult['status'], extra: Partial<ApprovalToolResult> = {}): { tool_result: ApprovalToolResult } {
  return {
    tool_result: {
      token: row.id,
      eventId: row.event_id,
      tool: row.tool_name,
      input: parseJson(row.tool_input),
      summary: row.summary,
      status,
      ...extra,
    },
  };
}

// ─── Request ─────────────────────────────────────────────────

export interface RequestApprovalInput {
  /** The event being handled when the run asked. It is parked as 'deferred' by approvalOutcome(). */
  eventId: string;
  principal?: string;
  runId?: string | null;
  /** The exact call to run on approval. The input is stored and is the only input the tool ever gets. */
  tool: { name: string; input?: unknown };
  /** What the operator sees: what the call does and why. */
  summary: string;
  /** Default 7 days, between 1 minute and 30 days. */
  ttlMs?: number;
  /**
   * Dedup key within the event. Defaults to a hash of the tool name and input,
   * so a retried run that asks for the same call gets the same token.
   */
  requestKey?: string;
  /** Agenda priority of the notification. Default 'high'. */
  priority?: 'low' | 'medium' | 'high';
  /** business_unit of the agenda notification. Default 'stackbilt', as for other agenda items. */
  businessUnit?: string;
}

export interface RequestApprovalResult {
  token: string;
  status: ApprovalStatus;
  expiresAt: string;
  agendaId: number | null;
  /** True when this event already asked for this call; nothing new was written. */
  duplicate: boolean;
}

/**
 * Record a tool call that needs the operator's approval, and an agenda item
 * telling them. Then return approvalOutcome(result) for the event, so the
 * runner parks it. Throws if the event isn't in this principal's inbox.
 */
export async function requestApproval(db: D1Database, input: RequestApprovalInput, now: Date = new Date()): Promise<RequestApprovalResult> {
  const principal = normalizePrincipal(input.principal);
  const eventId = requireText(input.eventId, 'eventId', 200);
  const toolName = requireText(input.tool?.name, 'tool.name', 200);
  const toolInput = jsonWithin(input.tool?.input, MAX_TOOL_INPUT_BYTES, 'tool.input');
  const summary = requireText(input.summary, 'summary');
  const ttl = input.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
  if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl < MIN_APPROVAL_TTL_MS || ttl > MAX_APPROVAL_TTL_MS) {
    throw new Error(`approval: ttlMs must be between ${MIN_APPROVAL_TTL_MS} and ${MAX_APPROVAL_TTL_MS}`);
  }
  if (Number.isNaN(now.getTime())) throw new Error('approval: now must be a valid Date');
  const priority = input.priority ?? 'high';
  if (!['low', 'medium', 'high'].includes(priority)) throw new Error('approval: priority must be low, medium or high');
  const requestKey = optionalText(input.requestKey, 200) ?? await sha256(JSON.stringify([toolName, toolInput]));

  const event = await db.prepare('SELECT status FROM agent_events WHERE id = ? AND principal = ?').bind(eventId, principal).first<{ status: string }>();
  if (!event) throw new Error(`approval: event ${eventId} is not in ${principal}'s inbox`);
  if (event.status !== 'claimed') throw new Error(`approval: event ${eventId} is ${event.status}; ask from the run that holds it`);

  const token = crypto.randomUUID();
  const ts = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttl).toISOString();
  const inserted = await db.prepare(
    `INSERT INTO agent_approvals (id, principal, event_id, run_id, request_key, tool_name, tool_input, summary, status, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
     ON CONFLICT (principal, event_id, request_key) DO NOTHING
     RETURNING id`,
  ).bind(token, principal, eventId, input.runId ?? null, requestKey, toolName, toolInput, summary, expiresAt, ts, ts).first<{ id: string }>();

  if (!inserted) {
    const existing = await db.prepare(
      'SELECT * FROM agent_approvals WHERE principal = ? AND event_id = ? AND request_key = ?',
    ).bind(principal, eventId, requestKey).first<ApprovalRow>();
    if (!existing) throw new Error('approval: insert returned no row and no duplicate was found');
    if (existing.tool_name !== toolName || existing.tool_input !== toolInput) {
      throw new Error(`approval: requestKey ${requestKey} was already used on this event for a different call (token ${existing.id})`);
    }
    return { token: existing.id, status: existing.status, expiresAt: existing.expires_at, agendaId: existing.agenda_id, duplicate: true };
  }

  // The agenda row is a notification, written after the approval so a failure
  // here leaves a listable approval (GET /api/approvals) rather than nothing.
  // A direct INSERT, not addAgendaItem(): its fuzzy dedup would fold distinct
  // approvals into one item.
  let agendaId: number | null = null;
  try {
    const item = `${APPROVAL_AGENDA_PREFIX} ${summary}`.slice(0, MAX_TEXT_CHARS);
    const context = JSON.stringify({ approval_token: token, tool: toolName, input: parseJson(toolInput), expires_at: expiresAt, principal });
    const agenda = await db.prepare(
      'INSERT INTO agent_agenda (item, context, priority, business_unit) VALUES (?, ?, ?, ?)',
    ).bind(item, context, priority, optionalText(input.businessUnit, 200) ?? 'stackbilt').run();
    agendaId = Number(agenda.meta?.last_row_id) || null;
    if (agendaId != null) {
      await db.prepare('UPDATE agent_approvals SET agenda_id = ? WHERE id = ?').bind(agendaId, token).run();
    }
  } catch {
    agendaId = null;
  }
  return { token, status: 'pending', expiresAt, agendaId, duplicate: false };
}

/** Start of the defer reason of every event parked for an approval. closeDeferredEvent matches the same text. */
export const APPROVAL_DEFER_PREFIX = 'awaiting approval ';

/** The runner outcome for the event that asked: park it until the decision. */
export function approvalOutcome(request: Pick<RequestApprovalResult, 'token' | 'status'>): RunOutcome {
  // A retried run can ask again after the decision (or expiry) already
  // happened; its tool_result is on its way or delivered, so there is nothing
  // to wait for. Parking the event then would leave it deferred for good.
  if (request.status !== 'pending') return { status: 'done' };
  return { status: 'deferred', reason: `${APPROVAL_DEFER_PREFIX}${request.token}` };
}

// ─── Decide ──────────────────────────────────────────────────

export type DecideApprovalResult =
  | { ok: true; approval: AgentApproval }
  | { ok: false; reason: 'not_found' | 'already_decided' | 'expired'; approval?: AgentApproval };

/**
 * Approve or deny a pending request, once. Approve enqueues an 'approval'
 * event for withApprovals() to execute; deny enqueues the refusal as the
 * 'tool_result' event. Both commit with the status change in one batch.
 * A token that is unknown (or another principal's, when `principal` is
 * given), already decided, or past its expiry is refused and changes nothing,
 * except that an expired one is marked expired and gets its refusal event.
 * Notify the principal's runner afterwards (e.g. notifyRunner()).
 */
export async function decideApproval(
  db: D1Database,
  token: string,
  opts: { decision: ApprovalDecision; decidedBy?: string; note?: string | null; principal?: string; now?: Date },
): Promise<DecideApprovalResult> {
  if (opts.decision !== 'approve' && opts.decision !== 'deny') throw new Error("approval: decision must be 'approve' or 'deny'");
  const now = opts.now ?? new Date();
  const ts = now.toISOString();
  const principal = opts.principal === undefined ? undefined : normalizePrincipal(opts.principal);
  const row = typeof token === 'string' && token ? await getRow(db, token, principal) : null;
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.status !== 'pending') return { ok: false, reason: 'already_decided', approval: rowToApproval(row) };
  if (row.expires_at <= ts) {
    await expireOne(db, row, ts);
    const after = await getRow(db, row.id);
    return { ok: false, reason: 'expired', approval: after ? rowToApproval(after) : undefined };
  }

  const status: ApprovalStatus = opts.decision === 'approve' ? 'approved' : 'denied';
  const decidedBy = optionalText(opts.decidedBy, 200) ?? 'operator';
  const note = optionalText(opts.note);
  const decided = { ...row, status, decided_by: decidedBy, decided_at: ts, note };
  const statements: D1PreparedStatement[] = [
    db.prepare(
      `UPDATE agent_approvals SET status = ?, decided_by = ?, decided_at = ?, note = ?, updated_at = ?
        WHERE id = ? AND status = 'pending' AND expires_at > ?`,
    ).bind(status, decidedBy, ts, note, ts, row.id, ts),
    status === 'approved'
      ? insertEventIf(db, {
        principal: row.principal, sourceId: row.id, kind: APPROVAL_EVENT_KIND,
        payload: { approval: { token: row.id, decision: 'approved' } },
        token: row.id, guardStatus: 'approved', now: ts,
      })
      : insertEventIf(db, {
        principal: row.principal, sourceId: `${row.id}:result`, kind: TOOL_RESULT_EVENT_KIND,
        payload: toolResultPayload(decided, 'denied', { note, decidedBy }),
        token: row.id, guardStatus: 'denied', now: ts,
      }),
    closeDeferredEvent(db, row.principal, row.event_id, ts),
  ];
  const agenda = resolveAgenda(db, row.agenda_id, status === 'approved' ? 'done' : 'dismissed');
  if (agenda) statements.push(agenda);
  const results = await db.batch(statements);
  if ((results[0]?.meta?.changes ?? 0) === 0) {
    // Lost a race with another decision or an expiry sweep.
    const after = await getRow(db, row.id);
    return { ok: false, reason: after?.status === 'expired' ? 'expired' : 'already_decided', approval: after ? rowToApproval(after) : undefined };
  }
  const after = await getRow(db, row.id);
  return { ok: true, approval: rowToApproval(after ?? decided) };
}

// ─── Expire ──────────────────────────────────────────────────

async function expireOne(db: D1Database, row: ApprovalRow, ts: string): Promise<boolean> {
  const statements: D1PreparedStatement[] = [
    db.prepare(
      `UPDATE agent_approvals SET status = 'expired', updated_at = ?
        WHERE id = ? AND status = 'pending' AND expires_at <= ?`,
    ).bind(ts, row.id, ts),
    insertEventIf(db, {
      principal: row.principal, sourceId: `${row.id}:result`, kind: TOOL_RESULT_EVENT_KIND,
      payload: toolResultPayload({ ...row, status: 'expired' }, 'expired', { error: 'approval expired before a decision' }),
      token: row.id, guardStatus: 'expired', now: ts,
    }),
    closeDeferredEvent(db, row.principal, row.event_id, ts),
  ];
  const agenda = resolveAgenda(db, row.agenda_id, 'dismissed');
  if (agenda) statements.push(agenda);
  const results = await db.batch(statements);
  return (results[0]?.meta?.changes ?? 0) > 0;
}

/**
 * Expire every pending request past its expires_at: each gets a refusal
 * tool_result event, so the agent learns it won't happen. Returns the
 * principals that got an event, to notify their runners.
 */
export async function expireApprovals(db: D1Database, opts: { now?: Date; limit?: number } = {}): Promise<{ expired: number; stuck: number; principals: string[] }> {
  const ts = (opts.now ?? new Date()).toISOString();
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)));
  const due = await db.prepare(
    "SELECT * FROM agent_approvals WHERE status = 'pending' AND expires_at <= ? ORDER BY expires_at LIMIT ?",
  ).bind(ts, limit).all<ApprovalRow>();
  let expired = 0;
  const principals = new Set<string>();
  for (const row of due.results ?? []) {
    if (await expireOne(db, row, ts)) { expired++; principals.add(row.principal); }
  }
  // Approved calls whose approval event failed for good (attempts used up,
  // e.g. the isolate died mid-call on the last attempt) would otherwise never
  // send a result. Finish them as failed. 'executing' means the call may
  // have run, so the result says the outcome is unknown.
  const stuckRows = await db.prepare(
    `SELECT a.* FROM agent_approvals a
       JOIN agent_events e ON e.principal = a.principal AND e.source = ? AND e.source_id = a.id
      WHERE a.status IN ('approved', 'executing') AND e.status = 'failed'
      LIMIT ?`,
  ).bind(APPROVAL_SOURCE, limit).all<ApprovalRow>();
  let stuck = 0;
  for (const row of stuckRows.results ?? []) {
    const error = row.status === 'executing'
      ? 'the approval event failed while the call was running; outcome unknown, check before retrying by hand'
      : 'the approval event failed before the call ran; it did not run';
    if (await finish(db, row, row.status, { status: 'failed', error })) { stuck++; principals.add(row.principal); }
  }
  return { expired, stuck, principals: [...principals] };
}

/** A scheduled task (createAegisApp({ scheduledTasks })) that expires overdue requests every tick. */
export function createApprovalExpiryTask<TEnv extends { db: D1Database } = { db: D1Database }>(opts: {
  name?: string;
  notify?: (env: TEnv, principal: string) => Promise<void>;
} = {}): { name: string; phase: 'heartbeat'; run: (env: TEnv) => Promise<void> } {
  return {
    name: opts.name ?? 'approval-expiry',
    phase: 'heartbeat',
    run: async (env) => {
      const { principals } = await expireApprovals(env.db);
      const errors: string[] = [];
      for (const principal of principals) {
        try { await opts.notify?.(env, principal); } catch (error) { errors.push(`notify ${principal}: ${errorText(error)}`); }
      }
      if (errors.length > 0) throw new Error(`approval-expiry: ${errors.join('; ')}`);
    },
  };
}

// ─── Execute ─────────────────────────────────────────────────

export interface ApprovedToolContext {
  principal: string;
  token: string;
  /** The approval as decided (summary, decidedBy, note, ...). */
  approval: AgentApproval;
  /** The run's abort signal. */
  signal: AbortSignal;
}

/** Runs one approved call. `input` is the stored input. The return value becomes tool_result.result. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ApprovedTool<A extends unknown[] = any[]> = (input: unknown, ctx: ApprovedToolContext, ...args: A) => Promise<unknown>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ApprovedToolRegistry<A extends unknown[] = any[]> = Record<string, ApprovedTool<A>>;

function isApprovalEvent(event: AgentEvent): boolean {
  return event.source === APPROVAL_SOURCE && event.kind === APPROVAL_EVENT_KIND;
}

function approvalToken(event: AgentEvent): string | null {
  const p = event.payload as { approval?: { token?: unknown } } | null;
  return typeof p?.approval?.token === 'string' ? p.approval.token : null;
}

async function finish(db: D1Database, row: ApprovalRow, from: ApprovalStatus, outcome: { status: 'executed' | 'failed'; result?: unknown; error?: string }): Promise<boolean> {
  const ts = new Date().toISOString();
  let resultJson: string | null = null;
  const error = outcome.error ?? null;
  if (outcome.status === 'executed') {
    try {
      resultJson = JSON.stringify(outcome.result === undefined ? null : outcome.result);
      if (new TextEncoder().encode(resultJson).length > MAX_TOOL_RESULT_BYTES) {
        resultJson = JSON.stringify({ truncated: true, preview: resultJson.slice(0, 4000) });
      }
    } catch (e) {
      resultJson = JSON.stringify({ unserialisable: errorText(e) });
    }
  }
  const result = resultJson == null ? undefined : JSON.parse(resultJson);
  const statements = () => [
    db.prepare(
      `UPDATE agent_approvals SET status = ?, result = ?, error = ?, updated_at = ? WHERE id = ? AND status = ?`,
    ).bind(outcome.status, resultJson, error, ts, row.id, from),
    insertEventIf(db, {
      principal: row.principal, sourceId: `${row.id}:result`, kind: TOOL_RESULT_EVENT_KIND,
      payload: toolResultPayload(row, outcome.status, {
        ...(outcome.status === 'executed' ? { result } : { error: error ?? 'failed' }),
        note: row.note, decidedBy: row.decided_by,
      }),
      token: row.id, guardStatus: outcome.status, now: ts,
    }),
  ];
  let results: D1Result[];
  try {
    results = await db.batch(statements());
  } catch {
    // One retry: after a call has run, losing its result to a transient D1
    // error would turn a known outcome into "outcome unknown".
    results = await db.batch(statements());
  }
  const changed = (results[0]?.meta?.changes ?? 0) > 0;
  if (!changed && from === 'executing') {
    // A newer run already reported "outcome unknown" (this run lost its lease
    // mid-call). The agent got that answer; keep the real outcome on the row
    // for the operator.
    await db.prepare(
      `UPDATE agent_approvals SET result = ?, error = COALESCE(error, '') || ?, updated_at = ?
        WHERE id = ? AND status = 'failed' AND result IS NULL AND error NOT LIKE '%(the call later %'`,
    ).bind(resultJson, resultJson != null ? ' (the call later returned; see result)' : ` (the call later failed: ${(error ?? 'unknown').slice(0, 300)})`, ts, row.id).run();
  }
  return changed;
}

/**
 * Settle one 'approval' event: run the approved call (at most once) and
 * enqueue its tool_result. Always returns 'done' unless D1 fails, in which
 * case it throws and the runner retries the event; the retry is safe.
 */
async function executeApproval<A extends unknown[]>(
  db: D1Database, event: AgentEvent, tools: ApprovedToolRegistry<A>, ctx: RunContext, args: A,
): Promise<RunOutcome> {
  const token = approvalToken(event);
  if (!token) return { status: 'failed', error: 'approval event has no token' };
  // The principal must match: an event can't run another principal's approval.
  let row = await getRow(db, token, event.principal);
  if (!row) return { status: 'failed', error: `no approval ${token} for ${event.principal}` };

  if (row.status === 'executing') {
    // A previous attempt started the call and died before recording it. Never call it twice.
    await finish(db, row, 'executing', { status: 'failed', error: 'execution was interrupted; outcome unknown, check before retrying by hand' });
    return { status: 'done' };
  }
  if (row.status === 'executed' || row.status === 'failed') return { status: 'done' };
  if (row.status !== 'approved') return { status: 'failed', error: `approval ${token} is ${row.status}, not approved` };

  const tool = Object.prototype.hasOwnProperty.call(tools, row.tool_name) ? tools[row.tool_name] : undefined;
  if (typeof tool !== 'function') {
    await finish(db, row, 'approved', { status: 'failed', error: `no executor registered for tool ${row.tool_name}` });
    return { status: 'done' };
  }
  if (ctx.signal.aborted) return { status: 'retry', error: 'run lost its lease before executing the approved call' };

  const claimed = await db.prepare(
    "UPDATE agent_approvals SET status = 'executing', updated_at = ? WHERE id = ? AND status = 'approved'",
  ).bind(new Date().toISOString(), row.id).run();
  if ((claimed.meta?.changes ?? 0) === 0) {
    // Another run (one that lost its lease) moved it first. Don't settle the
    // event as done: if that run dies mid-call nothing would ever report. The
    // retry finds 'executing' (reports outcome unknown) or a finished row.
    return { status: 'retry', error: 'another run started this approved call; checking again' };
  }
  row = { ...row, status: 'executing' };

  let outcome: { status: 'executed' | 'failed'; result?: unknown; error?: string };
  try {
    const result = await tool(parseJson(row.tool_input), { principal: row.principal, token: row.id, approval: rowToApproval(row), signal: ctx.signal }, ...args);
    outcome = { status: 'executed', result };
  } catch (error) {
    outcome = { status: 'failed', error: errorText(error) };
  }
  await finish(db, row, 'executing', outcome);
  return { status: 'done' };
}

/**
 * tool_result events: close the event that asked if it is still deferred.
 * Covers a decision that landed before the asking run had parked its event.
 */
async function closeAskingEvents(db: D1Database, events: AgentEvent[]): Promise<void> {
  const ts = new Date().toISOString();
  for (const event of events) {
    if (event.source !== APPROVAL_SOURCE || event.kind !== TOOL_RESULT_EVENT_KIND) continue;
    const eventId = (event.payload as { tool_result?: { eventId?: unknown } } | null)?.tool_result?.eventId;
    if (typeof eventId === 'string') await closeDeferredEvent(db, event.principal, eventId, ts).run();
  }
}

type HandlerResult = void | null | RunOutcome | Record<string, RunOutcome>;

/**
 * Wrap a runner handler (kernel/runner BatchHandler, or the agent-runner DO's
 * handle(events, ctx, env)) so 'approval' events are executed by core with
 * `tools`. The inner handler gets every other event, including the
 * 'tool_result' events, and is not called when nothing is left for it.
 *
 *   handle: withApprovals({ db: (env) => env.DB, tools: { merge_pr: (input, ctx, env) => ... } },
 *     async (events, ctx, env) => { ... })
 */
export function withApprovals<A extends unknown[], C extends RunContext = RunContext>(
  opts: { db: (...args: A) => D1Database; tools: ApprovedToolRegistry<A> },
  inner: (events: AgentEvent[], ctx: C, ...args: A) => Promise<HandlerResult>,
): (events: AgentEvent[], ctx: C, ...args: A) => Promise<HandlerResult> {
  return async (events, ctx, ...args) => {
    const db = opts.db(...args);
    const outcomes: Record<string, RunOutcome> = {};
    const rest: AgentEvent[] = [];
    for (const event of events) {
      if (isApprovalEvent(event)) outcomes[event.id] = await executeApproval(db, event, opts.tools, ctx, args);
      else rest.push(event);
    }
    // Before the inner handler, so a failed close (D1 error) throws here and
    // the runner retries the batch before any of its side effects; approval
    // events already settled above are idempotent on retry.
    await closeAskingEvents(db, rest);
    if (rest.length === 0) return outcomes;

    const result = await inner(rest, ctx, ...args);
    if (result === undefined || result === null) {
      for (const event of rest) outcomes[event.id] = { status: 'done' };
    } else if (typeof result === 'object' && !Array.isArray(result) && 'status' in result) {
      for (const event of rest) outcomes[event.id] = result as RunOutcome;
    } else if (typeof result === 'object' && !Array.isArray(result)) {
      const map = result as Record<string, RunOutcome>;
      for (const event of rest) if (map[event.id] !== undefined) outcomes[event.id] = map[event.id];
    } else {
      // Invalid: hand the runner something it rejects, so it retries these events with its usual error.
      for (const event of rest) outcomes[event.id] = result as unknown as RunOutcome;
    }
    return outcomes;
  };
}

// ─── Operator tools (MCP) ────────────────────────────────────

export const APPROVAL_OPERATOR_TOOLS = [
  {
    name: 'list_approvals',
    description: 'List tool calls waiting for the operator\'s approval (or, with status, past ones).',
    input_schema: {
      type: 'object' as const,
      properties: {
        status: { type: 'string', enum: ['pending', 'approved', 'executing', 'executed', 'failed', 'denied', 'expired'] },
        principal: { type: 'string' },
      },
    },
  },
  {
    name: 'decide_approval',
    description: 'Approve or deny one pending tool call by its token. Approve runs exactly the stored call once; deny sends the agent a refusal.',
    input_schema: {
      type: 'object' as const,
      properties: {
        token: { type: 'string' },
        decision: { type: 'string', enum: ['approve', 'deny'] },
        note: { type: 'string', description: 'Optional note passed to the agent with the result' },
      },
      required: ['token', 'decision'],
    },
  },
];

/**
 * Handle list_approvals / decide_approval. Returns null for any other tool.
 * Operator-only: never give these to an agent, or it could approve itself.
 */
export async function handleApprovalOperatorTool(
  db: D1Database,
  name: string,
  input: Record<string, unknown>,
  opts: { decidedBy?: string; now?: Date } = {},
): Promise<{ text: string; isError?: boolean } | null> {
  try {
    if (name === 'list_approvals') {
      const status = typeof input.status === 'string' ? input.status as ApprovalStatus : 'pending';
      if (!['pending', 'approved', 'executing', 'executed', 'failed', 'denied', 'expired'].includes(status)) {
        return { text: `Error: unknown status ${status}.`, isError: true };
      }
      const principal = typeof input.principal === 'string' ? input.principal : undefined;
      const list = await listApprovals(db, { status, principal });
      if (list.length === 0) return { text: `No ${status} approvals.` };
      return { text: list.map((a) => `- ${a.token} [${a.status}] ${a.principal}: ${a.toolName} — ${a.summary} (expires ${a.expiresAt})`).join('\n') };
    }
    if (name === 'decide_approval') {
      const decision = input.decision;
      if (decision !== 'approve' && decision !== 'deny') return { text: "Error: decision must be 'approve' or 'deny'.", isError: true };
      const outcome = await decideApproval(db, String(input.token ?? ''), {
        decision, decidedBy: opts.decidedBy ?? 'operator', note: typeof input.note === 'string' ? input.note : null, now: opts.now,
      });
      if (!outcome.ok) return { text: `Error: approval ${String(input.token)} ${outcome.reason.replace('_', ' ')}.`, isError: true };
      return { text: `Approval ${outcome.approval.token} ${outcome.approval.status}.` };
    }
  } catch (error) {
    return { text: `Error: ${errorText(error)}`, isError: true };
  }
  return null;
}
