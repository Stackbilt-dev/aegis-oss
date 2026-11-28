// Operator-only manual runs of scheduled tasks (#80).
//
//   GET  /api/scheduled-tasks             -> every runnable task name
//   POST /api/scheduled-tasks/:name/run   -> run that one task now
//
// Both sit behind bearerAuth like every other /api route: a run can make LLM
// calls, write memory and send notifications outside its normal schedule. The
// run skips the cron cycle's hour gates but not a task's own internal gates.
// The response carries the task's status and duration. The run is also handed
// to ctx.waitUntil, so a client that disconnects mid-run doesn't cancel it.
//
// buildEnv is required and must be the builder the deployment's scheduled
// handler uses: a thinner env (e.g. one missing a binding a task checks) makes
// the task skip work and still report ok, which defeats the point of a manual
// verification run.

import { Hono } from 'hono';
import type { Env } from '../types.js';
import type { EdgeEnv } from '../kernel/dispatch.js';
import {
  listScheduledTasks,
  runNamedScheduledTask,
  type ExtensionScheduledTask,
} from '../kernel/scheduled/index.js';

export interface ScheduledTaskRoutesOptions {
  /** Extension tasks (createAegisApp's scheduledTasks) that can also be run by name. */
  extensionTasks?: readonly ExtensionScheduledTask[];
  /** Builds the env tasks run with: the same builder the scheduled handler uses. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  buildEnv: (env: any, ctx?: ExecutionContext) => EdgeEnv;
}

export function createScheduledTaskRoutes(opts: ScheduledTaskRoutesOptions): Hono<{ Bindings: Env }> {
  const extensionTasks = opts.extensionTasks ?? [];
  const buildEnv = opts.buildEnv;
  const routes = new Hono<{ Bindings: Env }>();

  routes.get('/api/scheduled-tasks', (c) => c.json({ tasks: listScheduledTasks(extensionTasks) }));

  routes.post('/api/scheduled-tasks/:name/run', async (c) => {
    const name = c.req.param('name');
    let ctx: ExecutionContext | undefined;
    try { ctx = c.executionCtx; } catch { ctx = undefined; }
    const running = runNamedScheduledTask(buildEnv(c.env, ctx), name, extensionTasks);
    ctx?.waitUntil(running);
    const outcome = await running;
    if (outcome.kind === 'unknown') return c.json({ error: `unknown scheduled task: ${name}` }, 404);
    if (outcome.kind === 'ambiguous') {
      return c.json({ error: `more than one scheduled task is named ${name}; rename one to run it by name` }, 409);
    }
    const { result, source } = outcome;
    return c.json({ ...result, source }, result.status === 'ok' ? 200 : 500);
  });

  return routes;
}
