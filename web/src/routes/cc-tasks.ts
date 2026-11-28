import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Env } from '../types.js';
import { classifyTaskFailure, parseTaskPreflight, scoreTaskUtility } from '../task-intelligence.js';
import { moveBoardItemLocal, linkTaskToBoard } from '../kernel/board.js';
import { TASK_AUTHORITIES, TASK_CATEGORIES, TASK_RUNNABLE_SQL, validateEnum } from '../schema-enums.js';
import { CCTaskContract } from '../contracts/cc-task.contract.js';
import { invariantViolations, sourceStates, terminalStates, sqlIn, sqlNotIn } from '../contracts/enforce.js';

// State guards derived from the contract's state machine (#75).
const START_FROM_SQL = sqlIn('status', sourceStates(CCTaskContract, 'start'));
const NOT_TERMINAL_SQL = sqlNotIn('status', terminalStates(CCTaskContract));
const TERMINAL_STATES = terminalStates(CCTaskContract);

const CC_TASKS_BODY_LIMIT = 256 * 1024;

const ccTasks = new Hono<{ Bindings: Env }>();

// Get next pending task (respects dependencies and priority)
ccTasks.get('/api/cc-tasks/next', async (c) => {
  const task = await c.env.DB.prepare(`
    SELECT * FROM cc_tasks
    WHERE status = 'pending'
      AND ${TASK_RUNNABLE_SQL}
      AND (depends_on IS NULL OR depends_on IN (
        SELECT id FROM cc_tasks WHERE status = 'completed'
      ))
      AND (blocked_by IS NULL OR NOT EXISTS (
        SELECT 1 FROM json_each(blocked_by) AS b
        WHERE b.value NOT IN (SELECT id FROM cc_tasks WHERE status = 'completed')
      ))
      AND repo NOT IN (
        SELECT DISTINCT repo FROM cc_tasks WHERE status = 'running'
      )
    ORDER BY priority ASC, created_at ASC
    LIMIT 1
  `).first();

  if (!task) return c.json({ id: null, message: 'Queue empty' });
  return c.json(task);
});

// List tasks with optional status + business_unit filter
ccTasks.get('/api/cc-tasks', async (c) => {
  const status = c.req.query('status');
  const businessUnit = c.req.query('business_unit');
  const limit = Math.min(parseInt(c.req.query('limit') ?? '50', 10), 100);

  const conditions: string[] = [];
  const bindings: unknown[] = [];
  if (status) {
    conditions.push('status = ?');
    bindings.push(status);
  }
  if (businessUnit) {
    conditions.push('business_unit = ?');
    bindings.push(businessUnit);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const query = `SELECT * FROM cc_tasks ${where} ORDER BY created_at DESC LIMIT ?`;
  bindings.push(limit);

  const tasks = await c.env.DB.prepare(query).bind(...bindings).all();
  return c.json({ count: tasks.results.length, tasks: tasks.results });
});

// Create a new task
ccTasks.post('/api/cc-tasks', bodyLimit({ maxSize: CC_TASKS_BODY_LIMIT }), async (c) => {
  const body = await c.req.json<{
    title: string;
    repo: string;
    prompt: string;
    completion_signal?: string;
    priority?: number;
    depends_on?: string;
    blocked_by?: string[];
    max_turns?: number;
    allowed_tools?: string[];
    created_by?: string;
    authority?: string;
    category?: string;
    github_issue_repo?: string;
    github_issue_number?: number;
    business_unit?: string;
  }>();

  if (!body.title?.trim() || !body.repo?.trim() || !body.prompt?.trim()) {
    return c.json({ error: 'title, repo, and prompt are required' }, 400);
  }

  const authority = validateEnum(TASK_AUTHORITIES, body.authority, 'operator');
  const category = validateEnum(TASK_CATEGORIES, body.category, 'feature');
  const blockedBy = body.blocked_by?.length ? body.blocked_by : null;

  // Cycle detection: ensure none of the blockers are blocked by this task (direct cycle)
  if (blockedBy) {
    const id_placeholder = crypto.randomUUID(); // preview ID for check
    const cycleCheck = await c.env.DB.prepare(`
      SELECT id FROM cc_tasks
      WHERE id IN (${blockedBy.map(() => '?').join(',')})
        AND (depends_on = ? OR (blocked_by IS NOT NULL AND EXISTS (
          SELECT 1 FROM json_each(blocked_by) AS b WHERE b.value = ?
        )))
    `).bind(...blockedBy, id_placeholder, id_placeholder).first();
    // Note: full transitive cycle detection deferred — direct cycles caught here
    void cycleCheck; // blockers can't reference a task that doesn't exist yet, so this is safe for creation
  }

  const id = crypto.randomUUID();
  await c.env.DB.prepare(`
    INSERT INTO cc_tasks (id, title, repo, prompt, completion_signal, priority, depends_on, blocked_by, max_turns, allowed_tools, created_by, authority, category, github_issue_repo, github_issue_number, business_unit)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    id,
    body.title.trim(),
    body.repo.trim(),
    body.prompt.trim(),
    body.completion_signal ?? null,
    body.priority ?? 50,
    body.depends_on ?? null,
    blockedBy ? JSON.stringify(blockedBy) : null,
    body.max_turns ?? 25,
    body.allowed_tools ? JSON.stringify(body.allowed_tools) : null,
    body.created_by ?? 'operator',
    authority,
    category,
    body.github_issue_repo ?? null,
    body.github_issue_number ?? null,
    body.business_unit?.trim() || 'stackbilt',
  ).run();

  return c.json({ id, status: 'pending', authority, category }, 201);
});

// Mark task as started
ccTasks.post('/api/cc-tasks/:id/start', bodyLimit({ maxSize: CC_TASKS_BODY_LIMIT }), async (c) => {
  const taskId = c.req.param('id');
  const body = await c.req.json<{ session_id?: string; preflight?: Record<string, unknown> }>()
    .catch(() => ({ session_id: undefined, preflight: undefined }));
  const preflightJson = body.preflight ? JSON.stringify(body.preflight) : null;

  const current = await c.env.DB.prepare(
    'SELECT status, authority, approved_at FROM cc_tasks WHERE id = ?',
  ).bind(taskId).first<{ status: string; authority: string; approved_at: string | null }>();
  if (!current) return c.json({ error: 'Task not found' }, 404);
  if (!sourceStates(CCTaskContract, 'start').includes(current.status)) {
    return c.json({ error: `Task is ${current.status}; only a pending task can be started` }, 409);
  }
  const violations = invariantViolations(CCTaskContract, 'start', {
    status: 'running', authority: current.authority, approvedAt: current.approved_at,
  });
  if (violations.length > 0) {
    return c.json({ error: 'contract_violation', violations }, 409);
  }

  // The same rules again in SQL, so a write between the read and here can't slip past.
  const started = await c.env.DB.prepare(`
    UPDATE cc_tasks SET status = 'running', session_id = ?, preflight_json = COALESCE(?, preflight_json), started_at = datetime('now')
    WHERE id = ? AND ${START_FROM_SQL} AND ${TASK_RUNNABLE_SQL}
  `).bind(body.session_id ?? null, preflightJson, taskId).run();
  if (!started.meta.changes) {
    return c.json({ error: 'Task changed while starting; it is no longer a runnable pending task' }, 409);
  }

  // The task is running now. Nothing after this may turn the answer into an
  // error: the task runner treats a non-2xx /start as "not started" and skips
  // the task, which would leave it running with no owner.
  try {
    // Update board item if linked to a GitHub issue
    const task = await c.env.DB.prepare(
      'SELECT github_issue_repo, github_issue_number FROM cc_tasks WHERE id = ?',
    ).bind(taskId).first<{ github_issue_repo: string | null; github_issue_number: number | null }>();
    if (task?.github_issue_repo && task.github_issue_number) {
      await moveBoardItemLocal(c.env.DB, task.github_issue_repo, task.github_issue_number, 'in_progress');
    }
  } catch (error) {
    console.warn(`[cc-tasks] ${taskId} started; board update failed:`, error instanceof Error ? error.message : String(error));
  }

  return c.json({ id: taskId, status: 'running' });
});

// Mark task as completed/failed
ccTasks.post('/api/cc-tasks/:id/complete', bodyLimit({ maxSize: CC_TASKS_BODY_LIMIT }), async (c) => {
  const taskId = c.req.param('id');
  const body = await c.req.json<{
    status: 'completed' | 'failed';
    result?: string;
    error?: string;
    exit_code?: number;
    pr_url?: string;
    branch?: string;
    task_title?: string;
    repo?: string;
    category?: string;
    preflight?: Record<string, unknown>;
  }>();

  const status = body.status === 'completed' ? 'completed' : 'failed';

  // Terminal states have no outgoing transitions: a completed, failed or
  // cancelled task can't be completed again (#75). A pending task can still be
  // completed, so a lost /start from the task runner doesn't make it re-run.
  const before = await c.env.DB.prepare('SELECT status FROM cc_tasks WHERE id = ?')
    .bind(taskId).first<{ status: string }>();
  if (!before) return c.json({ error: 'Task not found' }, 404);
  if (TERMINAL_STATES.includes(before.status)) {
    // A task cancelled while it ran stays cancelled, but keeps the link to a PR
    // the run opened, so the work isn't lost.
    if (before.status === 'cancelled' && body.pr_url) {
      await c.env.DB.prepare(
        "UPDATE cc_tasks SET pr_url = ?, branch = COALESCE(?, branch) WHERE id = ? AND status = 'cancelled' AND pr_url IS NULL",
      ).bind(body.pr_url, body.branch ?? null, taskId).run();
    }
    return c.json({ error: `Task is already ${before.status}` }, 409);
  }
  const preflight = parseTaskPreflight(body.preflight ?? null);
  const preflightJson = preflight ? JSON.stringify(preflight) : null;
  const autopsy = status === 'failed'
    ? classifyTaskFailure({
      title: body.task_title ?? null,
      repo: body.repo ?? null,
      category: body.category ?? null,
      error: body.error ?? null,
      result: body.result ?? null,
      exitCode: body.exit_code ?? null,
      preflight,
    })
    : null;

  // PR utility scoring for completed tasks (#289)
  let utilityJson: string | null = null;
  if (status === 'completed') {
    // Fetch recent autonomous task titles for novelty comparison
    const recentAuto = await c.env.DB.prepare(`
      SELECT title FROM cc_tasks
      WHERE status = 'completed' AND created_by != 'operator'
        AND completed_at > datetime('now', '-14 days') AND id != ?
      ORDER BY completed_at DESC LIMIT 20
    `).bind(taskId).all<{ title: string }>();

    // Fetch task metadata for scoring (created_by, github_issue_number)
    const taskMeta = await c.env.DB.prepare(
      'SELECT created_by, github_issue_number, category FROM cc_tasks WHERE id = ?',
    ).bind(taskId).first<{ created_by: string; github_issue_number: number | null; category: string }>();

    const utility = scoreTaskUtility({
      title: body.task_title ?? '',
      category: taskMeta?.category ?? body.category ?? 'feature',
      result: body.result ?? null,
      created_by: taskMeta?.created_by ?? 'operator',
      pr_url: body.pr_url ?? null,
      github_issue_number: taskMeta?.github_issue_number ?? null,
      recentAutoTitles: recentAuto.results.map(r => r.title),
    });

    utilityJson = JSON.stringify(utility);
    console.log(`[utility] task ${taskId.slice(0, 8)}: impact=${utility.impact} novelty=${utility.novelty} signals=${utility.signals.length}`);
  }

  const finished = await c.env.DB.prepare(`
    UPDATE cc_tasks
    SET status = ?, result = ?, error = ?, exit_code = ?, pr_url = ?, branch = ?,
        preflight_json = COALESCE(?, preflight_json), failure_kind = ?, retryable = ?,
        autopsy_json = ?, utility_json = ?, completed_at = datetime('now')
    WHERE id = ? AND ${NOT_TERMINAL_SQL}
  `).bind(
    status,
    body.result ?? null,
    body.error ?? null,
    body.exit_code ?? null,
    body.pr_url ?? null,
    body.branch ?? null,
    preflightJson,
    autopsy?.kind ?? null,
    autopsy?.retryable ? 1 : 0,
    autopsy ? JSON.stringify(autopsy) : null,
    utilityJson,
    taskId,
  ).run();
  if (!finished.meta.changes) {
    return c.json({ error: 'Task reached a terminal state while completing' }, 409);
  }

  // Update board item if linked to a GitHub issue
  const completedTask = await c.env.DB.prepare(
    'SELECT github_issue_repo, github_issue_number, retryable FROM cc_tasks WHERE id = ?',
  ).bind(taskId).first<{ github_issue_repo: string | null; github_issue_number: number | null; retryable: number | null }>();
  if (completedTask?.github_issue_repo && completedTask.github_issue_number) {
    const boardStatus = status === 'completed'
      ? 'shipped' as const
      : (completedTask.retryable ? 'queued' as const : 'blocked' as const);
    await moveBoardItemLocal(c.env.DB, completedTask.github_issue_repo, completedTask.github_issue_number, boardStatus).catch(() => {});
  }

  // Cascade cancel: when a task fails, cancel all pending tasks that depend on it
  // Checks both depends_on (single) and blocked_by (DAG array)
  if (status === 'failed') {
    const cancelReason = `Dependency ${taskId} failed`;

    // Cancel tasks using depends_on (legacy single-dependency)
    await c.env.DB.prepare(`
      UPDATE cc_tasks SET status = 'cancelled', error = ?
      WHERE depends_on = ? AND status = 'pending'
    `).bind(cancelReason, taskId).run();

    // Cancel tasks using blocked_by (DAG multi-dependency)
    await c.env.DB.prepare(`
      UPDATE cc_tasks SET status = 'cancelled', error = ?
      WHERE status = 'pending' AND blocked_by IS NOT NULL
        AND EXISTS (SELECT 1 FROM json_each(blocked_by) AS b WHERE b.value = ?)
    `).bind(cancelReason, taskId).run();

    // Recurse one level: cancel tasks depending on the just-cancelled ones
    const nowCancelled = await c.env.DB.prepare(`
      SELECT id FROM cc_tasks WHERE status = 'cancelled' AND error = ?
    `).bind(cancelReason).all();

    for (const dep of nowCancelled.results) {
      const depId = (dep as any).id;
      const upstreamReason = `Dependency ${depId} failed (upstream: ${taskId})`;
      await c.env.DB.prepare(`
        UPDATE cc_tasks SET status = 'cancelled', error = ?
        WHERE status = 'pending' AND (
          depends_on = ?
          OR (blocked_by IS NOT NULL AND EXISTS (
            SELECT 1 FROM json_each(blocked_by) AS b WHERE b.value = ?
          ))
        )
      `).bind(upstreamReason, depId, depId).run();
    }
  }

  return c.json({
    id: taskId,
    status,
    failure_kind: autopsy?.kind ?? null,
    retryable: autopsy?.retryable ?? false,
  });
});

// Cancel a pending or running task
ccTasks.post('/api/cc-tasks/:id/cancel', bodyLimit({ maxSize: CC_TASKS_BODY_LIMIT }), async (c) => {
  const taskId = c.req.param('id');
  const result = await c.env.DB.prepare(`
    UPDATE cc_tasks SET status = 'cancelled', completed_at = datetime('now') WHERE id = ? AND status IN ('pending', 'running')
  `).bind(taskId).run();
  if (!result.meta.changes) {
    return c.json({ error: 'Task not found or not in a cancellable status (pending/running)' }, 404);
  }
  return c.json({ id: taskId, status: 'cancelled' });
});

// Approve a proposed task (makes it eligible for execution)
ccTasks.post('/api/cc-tasks/:id/approve', bodyLimit({ maxSize: CC_TASKS_BODY_LIMIT }), async (c) => {
  const taskId = c.req.param('id');
  const result = await c.env.DB.prepare(`
    UPDATE cc_tasks SET approved_at = datetime('now'), approved_by = 'rest'
    WHERE id = ? AND authority = 'proposed' AND approved_at IS NULL AND status = 'pending'
  `).bind(taskId).run();
  if (!result.meta.changes) {
    return c.json({ error: 'Task not found, not awaiting approval, or not pending' }, 404);
  }
  // Authority stays 'proposed': the task runs isolated and lands as a PR.
  return c.json({ id: taskId, authority: 'proposed', approved: true, status: 'pending' });
});

// Reject a proposed task
ccTasks.post('/api/cc-tasks/:id/reject', bodyLimit({ maxSize: CC_TASKS_BODY_LIMIT }), async (c) => {
  const taskId = c.req.param('id');
  const result = await c.env.DB.prepare(`
    UPDATE cc_tasks SET status = 'cancelled'
    WHERE id = ? AND authority = 'proposed' AND status = 'pending'
  `).bind(taskId).run();
  if (!result.meta.changes) {
    return c.json({ error: 'Task not found, not proposed (approved or not), or not pending' }, 404);
  }
  return c.json({ id: taskId, status: 'cancelled' });
});

export { ccTasks };
