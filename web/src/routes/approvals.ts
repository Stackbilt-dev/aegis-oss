// Operator routes for deferred approvals (#100 step 2, kernel/approvals.ts).
//
//   GET  /api/approvals?status=pending&principal=…   -> list (default: pending)
//   GET  /api/approvals/:token                       -> one approval
//   POST /api/approvals/:token/approve  { note? }    -> 200, or 404 / 409 / 410
//   POST /api/approvals/:token/deny     { note? }
//
// Not mounted by default. Mount with createAegisApp({ routes: [{ prefix: '/',
// router: createApprovalRoutes({ notify }) }] }); every /api route there sits
// behind bearerAuth, so only the operator can decide. Never expose these to
// an agent: an agent that can call them can approve its own requests.

import { Hono } from 'hono';
import type { Env } from '../types.js';
import { decideApproval, getApproval, listApprovals, type ApprovalStatus } from '../kernel/approvals.js';

const STATUSES = new Set(['pending', 'approved', 'executing', 'executed', 'failed', 'denied', 'expired']);

export interface ApprovalRoutesOptions {
  /** Wake the principal's runner after a decision, e.g. (env, p) => notifyRunner(env.AGENT_RUNNER, p). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  notify?: (env: any, principal: string) => Promise<void>;
  /** Recorded as decided_by. Default 'operator'. */
  decidedBy?: string;
}

export function createApprovalRoutes(opts: ApprovalRoutesOptions = {}): Hono<{ Bindings: Env }> {
  const routes = new Hono<{ Bindings: Env }>();

  routes.get('/api/approvals', async (c) => {
    const status = c.req.query('status') ?? 'pending';
    if (!STATUSES.has(status)) return c.json({ error: `unknown status: ${status}` }, 400);
    try {
      const approvals = await listApprovals(c.env.DB, {
        status: status as ApprovalStatus,
        principal: c.req.query('principal') || undefined,
        limit: Number(c.req.query('limit')) || undefined,
      });
      return c.json({ approvals });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  routes.get('/api/approvals/:token', async (c) => {
    const approval = await getApproval(c.env.DB, c.req.param('token'));
    return approval ? c.json({ approval }) : c.json({ error: 'not_found' }, 404);
  });

  for (const decision of ['approve', 'deny'] as const) {
    routes.post(`/api/approvals/:token/${decision}`, async (c) => {
      let note: string | null = null;
      try {
        const body = await c.req.json<{ note?: unknown }>();
        if (typeof body?.note === 'string') note = body.note;
      } catch { /* no body or not JSON: no note */ }

      const outcome = await decideApproval(c.env.DB, c.req.param('token'), {
        decision, decidedBy: opts.decidedBy ?? 'operator', note,
      });
      if (!outcome.ok) {
        const code = outcome.reason === 'not_found' ? 404 : outcome.reason === 'expired' ? 410 : 409;
        return c.json({ error: outcome.reason, approval: outcome.approval ?? null }, code);
      }
      if (opts.notify) {
        let ctx: ExecutionContext | undefined;
        try { ctx = c.executionCtx; } catch { ctx = undefined; }
        // The decision is committed; a lost notify only delays the run (see the runner's safety net).
        const notifying = opts.notify(c.env, outcome.approval.principal).catch(() => undefined);
        if (ctx) ctx.waitUntil(notifying); else await notifying;
      }
      return c.json({ approval: outcome.approval });
    });
  }

  return routes;
}
