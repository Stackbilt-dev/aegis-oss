// Operator-only manual runs of scheduled tasks (#80).
//
//   GET  /api/scheduled-tasks             -> every runnable task name
//   POST /api/scheduled-tasks/:name/run   -> run that one task now
//
// Both sit behind bearerAuth like every other /api route: a run can make LLM
// calls, write memory and send notifications outside its normal schedule. The
// run skips the cron cycle's hour gates but not a task's own internal gates.
// It is synchronous: the response carries the task's status and duration.

import { Hono } from 'hono';
import type { Env } from '../types.js';
import type { EdgeEnv } from '../kernel/dispatch.js';
import { buildEdgeEnv } from '../edge-env.js';
import {
  listScheduledTasks,
  runNamedScheduledTask,
  type ExtensionScheduledTask,
} from '../kernel/scheduled/index.js';

export interface ScheduledTaskRoutesOptions {
  /** Extension tasks (createAegisApp's scheduledTasks) that can also be run by name. */
  extensionTasks?: readonly ExtensionScheduledTask[];
  /** Builds the env tasks run with. Defaults to buildEdgeEnv(env, ctx). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  buildEnv?: (env: any, ctx?: ExecutionContext) => EdgeEnv;
}

export function createScheduledTaskRoutes(opts: ScheduledTaskRoutesOptions = {}): Hono<{ Bindings: Env }> {
  const extensionTasks = opts.extensionTasks ?? [];
  const buildEnv = opts.buildEnv ?? buildEdgeEnv;
  const routes = new Hono<{ Bindings: Env }>();

  routes.get('/api/scheduled-tasks', (c) => c.json({ tasks: listScheduledTasks(extensionTasks) }));

  routes.post('/api/scheduled-tasks/:name/run', async (c) => {
    const name = c.req.param('name');
    let ctx: ExecutionContext | undefined;
    try { ctx = c.executionCtx; } catch { ctx = undefined; }
    const outcome = await runNamedScheduledTask(buildEnv(c.env, ctx), name, extensionTasks);
    if (outcome.kind === 'unknown') return c.json({ error: `unknown scheduled task: ${name}` }, 404);
    if (outcome.kind === 'ambiguous') {
      return c.json({ error: `more than one scheduled task is named ${name}; rename one to run it by name` }, 409);
    }
    const { result, source } = outcome;
    return c.json({ ...result, source }, result.status === 'ok' ? 200 : 500);
  });

  return routes;
}

/** Core tasks only. createAegisApp mounts its own instance with extension tasks. */
export const scheduledTasks = createScheduledTaskRoutes();
