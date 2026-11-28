import { type EdgeEnv } from '../dispatch.js';
import { type ImgForgeConfig } from '../../content/index.js';
import { operatorConfig } from '../../operator/index.js';
import { runHeartbeat } from './heartbeat.js';
import { runMemoryConsolidation } from './consolidation.js';
import { runSelfImprovementAnalysis, runSelfImprovementHousekeeping, runInfraComplianceCheck } from './self-improvement.js';
import { runGoalLoop } from './goals.js';
import { runRoundtableContentGeneration, runDispatchContentGeneration, runColumnContentGeneration } from './content.js';
import { runAgendaEscalation } from './escalation.js';
import { runMemoryReflectionCycle, runOperatorLogCycle } from './reflection.js';
import { runCuriosityCycle } from './curiosity.js';
import { runDreamingCycle } from './dreaming.js';
import { runProductHealthSweep } from './product-health.js';
import { runIssueWatcher } from './issue-watcher.js';
import { runCiWatcher } from './ci-watcher.js';
import { runDailyDigest } from './digest.js';
import { runArgusNotifications } from './argus-notify.js';
import { runArgusHeartbeat } from './argus-heartbeat.js';
import { runCognitiveMetrics } from './cognitive-metrics.js';
import { runArgusAnalytics } from './argus-analytics.js';
import { runPrReadyFlag } from './pr-ready.js';
import { runFeedWatcher } from './feed-watcher.js';
import { runCostReport } from './cost-report.js';
import { runBoardSync } from './board-sync.js';
import { runContentDrip } from './content-drip.js';
import { runInboxProcessor } from './inbox-processor.js';
import { runAgentDispatch } from './agent-dispatch.js';
import { runConversationFactExtraction } from './conversation-facts.js';
import { runEntropyDetection } from './entropy.js';
import { runSocialEngagement } from './social-engage.js';
import { runDevActivity } from './dev-activity.js';
import { runIssueProposer } from './issue-proposer.js';
import { InMemoryErrorTracker } from '../../lib/observability/errors.js';
import { getChainHead, prepareTaskAuditRecord } from './task-audit.js';

export function buildImgForgeConfig(env: EdgeEnv): ImgForgeConfig | undefined {
  if (!env.imgForgeFetcher || !env.imgForgeSbSecret || !operatorConfig.integrations.imgForge.enabled) {
    return undefined;
  }
  return {
    fetcher: env.imgForgeFetcher,
    sbSecret: env.imgForgeSbSecret,
    baseUrl: operatorConfig.integrations.imgForge.baseUrl,
  };
}

// --- Task Runner Infrastructure ---

type TaskKind = 'heartbeat' | 'cron';

/** Outcome of one task run, as recorded in task_runs. */
export interface TaskRunResult {
  name: string;
  status: 'ok' | 'error';
  durationMs: number;
  error?: string;
}

// Per-run state. Each cron cycle (and each manual run) gets its own, so a
// manual run that overlaps a cron cycle in the same isolate can't clobber the
// cycle's error tracker or audit-chain head.
interface RunState {
  // Aggregates/deduplicates errors within the run
  errorTracker: InMemoryErrorTracker;
  // Audit chain head -- loaded once per run, updated after each task
  chainHead: string | null;
  // Core tasks this cycle skips because events run them (#100 step 5)
  skip?: ReadonlySet<string>;
}

async function newRunState(db: D1Database): Promise<RunState> {
  let chainHead: string | null;
  try {
    chainHead = await getChainHead(db);
  } catch {
    chainHead = null; // audit chain is best-effort
  }
  return { errorTracker: new InMemoryErrorTracker(), chainHead };
}

async function recordTaskRun(
  db: D1Database,
  taskName: string,
  status: 'ok' | 'error' | 'skipped',
  durationMs: number,
  errorMessage?: string,
): Promise<void> {
  try {
    await db.prepare(
      'INSERT INTO task_runs (task_name, status, duration_ms, error_message) VALUES (?, ?, ?, ?)'
    ).bind(taskName, status, durationMs, errorMessage ?? null).run();
  } catch {
    // Don't let observability failures break the scheduler
  }
}

// Record a run: the task_runs row and, while the audit chain is live, its
// audit record, sent as one db.batch() -- one D1 query, the same count as the
// task_runs row alone (Workers Free allows 50 per invocation, #107). A batch
// is atomic; if it fails, the task_runs row is written alone and the chain
// head stays where it was, so the chain never skips a record it didn't store.
async function recordRun(
  env: EdgeEnv,
  state: RunState,
  name: string,
  status: 'ok' | 'error',
  durationMs: number,
  errorMessage?: string,
): Promise<void> {
  if (state.chainHead !== null) {
    try {
      const audit = await prepareTaskAuditRecord(env.db, {
        taskName: name, status, durationMs, errorMessage, chainHead: state.chainHead,
      });
      const run = env.db.prepare(
        'INSERT INTO task_runs (task_name, status, duration_ms, error_message) VALUES (?, ?, ?, ?)'
      ).bind(name, status, durationMs, errorMessage ?? null);
      await env.db.batch([run, audit.statement]);
      state.chainHead = audit.hash;
      return;
    } catch { /* audit is best-effort: fall back to the task_runs row alone */ }
  }
  await recordTaskRun(env.db, name, status, durationMs, errorMessage);
}

async function runTask(
  env: EdgeEnv,
  state: RunState,
  name: string,
  kind: TaskKind,
  fn: (env: EdgeEnv) => Promise<void>,
): Promise<TaskRunResult> {
  const start = Date.now();
  try {
    await fn(env);
    const duration = Date.now() - start;
    await recordRun(env, state, name, 'ok', duration);
    return { name, status: 'ok', durationMs: duration };
  } catch (err) {
    const duration = Date.now() - start;
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[${kind}] ${name} failed:`, msg);
    await recordRun(env, state, name, 'error', duration, msg);

    // Error tracker: aggregate for end-of-cycle summary
    state.errorTracker.track(err instanceof Error ? err : new Error(msg));
    return { name, status: 'error', durationMs: duration, error: msg };
  }
}

// --- Core Task Registry ---
// Every core scheduled task, by the name it records in task_runs. The phases
// below run these by name, so any task the cron cycle runs can also be run on
// its own with runScheduledTask(). The registry holds no schedule: hour gates
// live in the phases, and many tasks also gate themselves internally
// (watermarks, "already ran today" checks), which a manual run still obeys.

export interface CoreScheduledTask {
  name: string;
  phase: TaskKind;
  run: (env: EdgeEnv) => Promise<void>;
}

const CORE_TASKS: readonly CoreScheduledTask[] = [
  // Heartbeat phase.
  // In the cycle, escalation's stale items feed the heartbeat task. Run alone,
  // escalation discards them and heartbeat runs without them.
  { name: 'escalation', phase: 'heartbeat', run: async (env) => { await runAgendaEscalation(env); } },
  { name: 'ci-watcher', phase: 'heartbeat', run: runCiWatcher },
  { name: 'argus-notify', phase: 'heartbeat', run: runArgusNotifications },
  { name: 'argus-heartbeat', phase: 'heartbeat', run: runArgusHeartbeat },
  { name: 'cognitive-metrics', phase: 'heartbeat', run: runCognitiveMetrics },
  { name: 'pr-ready', phase: 'heartbeat', run: runPrReadyFlag },
  { name: 'inbox', phase: 'heartbeat', run: runInboxProcessor },
  { name: 'agent-dispatch', phase: 'heartbeat', run: runAgentDispatch },
  { name: 'consolidation', phase: 'heartbeat', run: runMemoryConsolidation },
  { name: 'heartbeat', phase: 'heartbeat', run: (env) => runHeartbeat(env) },
  { name: 'product-health', phase: 'heartbeat', run: runProductHealthSweep },
  { name: 'self-improvement-housekeeping', phase: 'heartbeat', run: runSelfImprovementHousekeeping },
  { name: 'entropy', phase: 'heartbeat', run: runEntropyDetection },
  { name: 'social-engage', phase: 'heartbeat', run: runSocialEngagement },
  // Cron phase
  { name: 'issue-watcher', phase: 'cron', run: runIssueWatcher },
  { name: 'board-sync', phase: 'cron', run: runBoardSync },
  { name: 'argus-analytics', phase: 'cron', run: runArgusAnalytics },
  { name: 'dev-activity', phase: 'cron', run: runDevActivity },
  { name: 'feed-watcher', phase: 'cron', run: runFeedWatcher },
  { name: 'cost-report', phase: 'cron', run: runCostReport },
  { name: 'issue-proposer', phase: 'cron', run: runIssueProposer },
  { name: 'self-improvement', phase: 'cron', run: runSelfImprovementAnalysis },
  { name: 'goals', phase: 'cron', run: runGoalLoop },
  { name: 'infra-compliance', phase: 'cron', run: runInfraComplianceCheck },
  { name: 'content-drip', phase: 'cron', run: runContentDrip },
  { name: 'roundtable', phase: 'cron', run: runRoundtableContentGeneration },
  { name: 'dispatch', phase: 'cron', run: runDispatchContentGeneration },
  { name: 'column', phase: 'cron', run: runColumnContentGeneration },
  { name: 'reflection', phase: 'cron', run: runMemoryReflectionCycle },
  { name: 'operator-log', phase: 'cron', run: runOperatorLogCycle },
  { name: 'daily-digest', phase: 'cron', run: runDailyDigest },
  { name: 'curiosity', phase: 'cron', run: runCuriosityCycle },
  { name: 'conversation-facts', phase: 'cron', run: runConversationFactExtraction },
  { name: 'dreaming', phase: 'cron', run: runDreamingCycle },
];

const CORE_TASK_BY_NAME = new Map(CORE_TASKS.map((t) => [t.name, t]));

/** Names and phases of every core scheduled task, in cycle order. */
export function listCoreScheduledTasks(): Array<{ name: string; phase: TaskKind }> {
  return CORE_TASKS.map(({ name, phase }) => ({ name, phase }));
}

// Tasks that can't move to events:
// - escalation hands its stale items to heartbeat in memory, so the two only
//   work together, in the cycle.
// - The rest check the UTC hour or weekday themselves and return early, which
//   is recorded as 'ok'. On a timer at any other time they would silently
//   never run. A test checks this list against the task files.
const CYCLE_ONLY_TASKS = new Set([
  'escalation', 'heartbeat',
  'argus-heartbeat', 'cognitive-metrics', 'pr-ready', 'entropy', 'social-engage',
  'argus-analytics', 'dev-activity', 'feed-watcher', 'cost-report', 'issue-proposer',
  'reflection', 'operator-log', 'daily-digest', 'curiosity',
]);

/** Check a list of core tasks to run from events instead of the cycle. Throws on a name that can't be. */
export function assertEventTasks(names: readonly string[]): ReadonlySet<string> {
  for (const name of names) {
    if (!CORE_TASK_BY_NAME.has(name)) throw new Error(`unknown core scheduled task: ${name}`);
    if (CYCLE_ONLY_TASKS.has(name)) throw new Error(`${name} can only run in the scheduled cycle`);
  }
  return new Set(names);
}

async function runCore(env: EdgeEnv, state: RunState, name: string): Promise<TaskRunResult | null> {
  const task = CORE_TASK_BY_NAME.get(name);
  if (!task) throw new Error(`unknown core scheduled task: ${name}`);
  if (state.skip?.has(name)) return null;
  return runTask(env, state, task.name, task.phase, task.run);
}

// --- Heartbeat Phase ---
// Runs every hour, never skipped. Cheap operations that share
// context and maintain system awareness. These are the pulse.

async function runHeartbeatPhase(env: EdgeEnv, state: RunState): Promise<void> {
  // Escalation runs first: bumps stale priorities, returns stale items for heartbeat
  let staleHighItems: import('./escalation.js').StaleHighItem[] = [];
  {
    const start = Date.now();
    try {
      staleHighItems = await runAgendaEscalation(env);
      await recordTaskRun(env.db, 'escalation', 'ok', Date.now() - start);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[heartbeat] escalation failed:', msg);
      await recordTaskRun(env.db, 'escalation', 'error', Date.now() - start, msg);
    }
  }

  // Awareness -- lightweight monitors, always run
  await runCore(env, state, 'ci-watcher');
  await runCore(env, state, 'argus-notify');
  await runCore(env, state, 'argus-heartbeat');
  await runCore(env, state, 'cognitive-metrics');
  await runCore(env, state, 'pr-ready');

  // Agent inbox -- process unread messages from peer agents
  await runCore(env, state, 'inbox');

  // Agent dispatch -- proactively route work to CodeBeast, MARA, Sera
  await runCore(env, state, 'agent-dispatch');

  // Memory maintenance
  await runCore(env, state, 'consolidation');
  await runTask(env, state, 'heartbeat', 'heartbeat', (e) => runHeartbeat(e, staleHighItems));
  await runCore(env, state, 'product-health');

  // Housekeeping -- outcomes, task patterns, CRIX
  await runCore(env, state, 'self-improvement-housekeeping');

  // Entropy -- ghost tasks, stale agenda, dormant goals (6-hourly, self-gated)
  await runCore(env, state, 'entropy');

  // Social engagement -- like replies, follow back, reply to comments (6-hourly, self-gated)
  await runCore(env, state, 'social-engage');
}

// --- Cron Phase ---
// Time-gated, isolated tasks. Each has its own frequency and
// internal time gate. These are the scheduled work.

async function runCronPhase(env: EdgeEnv, state: RunState): Promise<void> {
  const hour = new Date().getUTCHours();

  // 2-hourly: issue watcher + board sync
  if (hour % 2 === 0) {
    await runCore(env, state, 'issue-watcher');
    await runCore(env, state, 'board-sync');
  }

  // Analytics + feeds + cost (internally time-gated)
  await runCore(env, state, 'argus-analytics');
  await runCore(env, state, 'dev-activity');
  await runCore(env, state, 'feed-watcher');
  await runCore(env, state, 'cost-report');

  // Issue proposer — auto-file GitHub issues from detection systems (6-hourly, self-gated)
  await runCore(env, state, 'issue-proposer');

  // Heavy tasks -- mutually exclusive to stay under 50 subrequest limit
  const isSelfImprovementHour = hour % 6 === 0;

  if (isSelfImprovementHour) {
    await runCore(env, state, 'self-improvement');
  } else {
    await runCore(env, state, 'goals');
  }

  // Daily infra compliance + docs drift (runs at 05 UTC)
  await runCore(env, state, 'infra-compliance');

  // Content drip -- publish scheduled social posts
  await runCore(env, state, 'content-drip');

  // Content generation -- time-guarded, won't fire most hours
  await runCore(env, state, 'roundtable');
  await runCore(env, state, 'dispatch');
  await runCore(env, state, 'column');

  // Introspection
  await runCore(env, state, 'reflection');
  await runCore(env, state, 'operator-log');
  await runCore(env, state, 'daily-digest');

  // Curiosity -- daily, non-self-improvement hours only
  if (!isSelfImprovementHour) {
    await runCore(env, state, 'curiosity');
  }

  // Conversation fact extraction -- 2-hourly, complements daily dreaming
  await runCore(env, state, 'conversation-facts');

  // Dreaming -- daily async reflection (self-gated via watermark)
  await runCore(env, state, 'dreaming');
}

// --- Main Entry Point ---

/**
 * Run one cron cycle. `eventTasks` are core tasks to skip because events run
 * them instead (see kernel/scheduled-events.ts). Default none.
 */
export async function runScheduledTasks(
  env: EdgeEnv,
  opts: { eventTasks?: readonly string[] } = {},
): Promise<void> {
  const skip = assertEventTasks(opts.eventTasks ?? []);
  // Initialize per-run observability
  const state: RunState = { ...await newRunState(env.db), skip };

  // Heartbeat first -- cheap, always runs, maintains awareness
  await runHeartbeatPhase(env, state);

  // Cron second -- time-gated, isolated, may be heavy
  await runCronPhase(env, state);

  // End-of-cycle error summary
  const stats = state.errorTracker.getErrorStats();
  if (stats.total > 0) {
    console.log(`[scheduler] Cycle errors: ${stats.total} (${Object.keys(stats.byType).length} types)`);
  }
}

// --- Manual Runs (#80) ---

/**
 * Run one core scheduled task by name, now, outside the cron cycle.
 *
 * Skips the cycle's hour gates (issue-watcher's 2-hourly slot, the
 * goals/self-improvement split, curiosity's hours) but not a task's own
 * internal gates. Records a task_runs row and an audit-chain entry exactly
 * like a cycle run. Returns null for an unknown name. A task that throws
 * resolves with status 'error'; it never rejects.
 */
export async function runScheduledTask(env: EdgeEnv, name: string): Promise<TaskRunResult | null> {
  const task = CORE_TASK_BY_NAME.get(name);
  if (!task) return null;
  const state = await newRunState(env.db);
  return runTask(env, state, task.name, task.phase, task.run);
}

/** The parts of an extension task (core.ts ScheduledTaskPlugin) the runner needs. */
export interface ExtensionScheduledTask {
  name: string;
  phase: TaskKind;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (env: any) => Promise<void>;
}

/**
 * Run one extension task and record its task_runs row. No audit-chain entry:
 * extension tasks never had one. Used by createAegisApp's cycle and manual runs.
 */
export async function runExtensionTask(env: EdgeEnv, task: ExtensionScheduledTask): Promise<TaskRunResult> {
  const start = Date.now();
  try {
    await task.run(env);
    const durationMs = Date.now() - start;
    await env.db.prepare(
      'INSERT INTO task_runs (task_name, status, duration_ms) VALUES (?, ?, ?)',
    ).bind(task.name, 'ok', durationMs).run().catch(() => {});
    return { name: task.name, status: 'ok', durationMs };
  } catch (err) {
    const durationMs = Date.now() - start;
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[ext:${task.phase}] ${task.name} failed:`, msg);
    await env.db.prepare(
      'INSERT INTO task_runs (task_name, status, duration_ms, error_message) VALUES (?, ?, ?, ?)',
    ).bind(task.name, 'error', durationMs, msg).run().catch(() => {});
    return { name: task.name, status: 'error', durationMs, error: msg };
  }
}

export type ScheduledTaskSource = 'core' | 'extension';

export type NamedTaskRun =
  | { kind: 'ran'; source: ScheduledTaskSource; result: TaskRunResult }
  | { kind: 'unknown' }
  | { kind: 'ambiguous' };

/**
 * Run a core or extension task by name. A name registered more than once
 * (core and extension, or two extensions) is refused as ambiguous rather than
 * silently picking one.
 */
export async function runNamedScheduledTask(
  env: EdgeEnv,
  name: string,
  extensionTasks: readonly ExtensionScheduledTask[] = [],
): Promise<NamedTaskRun> {
  const ext = extensionTasks.filter((t) => t.name === name);
  const core = CORE_TASK_BY_NAME.get(name);
  if ((core ? 1 : 0) + ext.length > 1) return { kind: 'ambiguous' };
  if (core) {
    const state = await newRunState(env.db);
    return { kind: 'ran', source: 'core', result: await runTask(env, state, core.name, core.phase, core.run) };
  }
  if (ext.length === 1) return { kind: 'ran', source: 'extension', result: await runExtensionTask(env, ext[0]) };
  return { kind: 'unknown' };
}

/** Every runnable task: core first (cycle order), then extensions. */
export function listScheduledTasks(
  extensionTasks: readonly ExtensionScheduledTask[] = [],
): Array<{ name: string; phase: TaskKind; source: ScheduledTaskSource }> {
  return [
    ...listCoreScheduledTasks().map((t) => ({ ...t, source: 'core' as const })),
    ...extensionTasks.map((t) => ({ name: t.name, phase: t.phase, source: 'extension' as const })),
  ];
}
