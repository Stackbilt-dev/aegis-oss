# Agent events: the durable event inbox

Step 1 of the always-on run model ([#100](https://github.com/Stackbilt-dev/aegis-oss/issues/100)). Module: `@stackbilt/aegis-core/kernel/events`. Table: `agent_events` (in `web/schema.sql`; existing databases need `web/migrations/0002_agent_events.sql`).

## Why

Before this module, every source of work started its own run: chat, webhooks, scheduled tasks, other agents. That design has several problems:

- When a run crashes, its work is lost.
- A redelivered webhook runs twice.
- Two quick user messages produce two replies.
- Nothing records what is waiting or what failed.

The inbox puts one durable list in front of all of them. Sources only insert, and one runner per principal does the work.

```
source ──enqueueEvent──▶ agent_events ──claimBatch──▶ run ──complete / fail / defer──▶ agent_events
                                ▲                       │
                                └──── renewClaim ───────┘  (while the run is long)
```

## Lifecycle

| Status | Meaning | Next |
|---|---|---|
| `pending` | Waiting. Claimable once `available_at` has passed. | `claimed` |
| `claimed` | Held by one run until `lease_until`. | `done`, `pending` (retry), `failed`, `deferred`, or `claimed` by another run if the lease lapses |
| `done` | Settled by the run. | none |
| `failed` | Out of attempts, `retry: false`, or the lease lapsed with no attempts left. The reason is in `error`. | none |
| `deferred` | Parked while the run waits outside itself (e.g. an approval). The reason is in `defer_reason`. The answer arrives as a **new** event; resuming the run is #100 step 2. | none (for now) |

## Semantics

### Dedup
- `(principal, source, source_id)` is unique, so the same delivery ID can safely appear in two principals' inboxes.
- Dedup lasts as long as the row. Re-enqueueing a delivery that is already `done` or `failed` returns the original ID with `duplicate: true` and inserts nothing.
- Omit `sourceId` (or pass an empty string) to skip dedup.
- There is no pruning yet. Retention, and therefore how long dedup lasts, will be set when pruning lands.

### Claims and leases
- `claimBatch` claims up to `limit` ready events for one principal, oldest first, in a single `UPDATE … RETURNING` statement. Two concurrent claims can't take the same row.
- A claim holds its events for `leaseMs` (default 10 min), stored per row as `lease_until`.
- Each claim sets only its own lease. A caller passing a short `leaseMs` can't take events from a claim whose lease is still live.
- A long run must call `renewClaim(claimId)` well before `leaseUntil`. It returns how many events the claim still holds. Fewer than claimed means another run took some after a lapse, and 0 means stop.
- **Fencing protects the row, not the outside world.** Settling and renewing require the run's `claimId`, so a run that lost its lease can't overwrite the newer run's result. Any side effects it already caused (a sent message, an API call) have still happened. Renew on time, and make side effects idempotent where you can.

### Attempts and retries
- Each event stores its own `max_attempts` (default 3, set at enqueue, max 20). Every claim counts as an attempt.
- `failEvent` puts the event back to `pending` after a backoff (default 30 s × attempts so far) while attempts remain. Otherwise, or with `retry: false`, it fails the event.
- A lease that lapses with no attempts left is failed by the next `claimBatch`, which reports it in `exhausted`.

### Limits and validation
- Payloads must be JSON-serialisable and at most 256 KB once serialised. `undefined` becomes `{}`, and `null` is stored as `null`.
- `limit` (1–100), `leaseMs` (up to 24 h) and `maxAttempts` must be finite numbers of at least 1. Dates must be valid. Anything else throws before touching the database.
- Timestamps are ISO 8601 strings from `Date#toISOString()` and are compared as text. Don't write rows with SQLite's `datetime('now')`, which uses a different format.

## Runner

Modules: `@stackbilt/aegis-core/kernel/runner` (the loop, with no Durable Object code) and `@stackbilt/aegis-core/durable-objects/agent-runner` (the DO).

```ts
import { createAgentRunnerDO, enqueueAndNotify } from '@stackbilt/aegis-core/durable-objects/agent-runner';

export const AgentRunnerDO = createAgentRunnerDO<Env>({
  async handle(events, ctx, env) {
    // One run for the whole batch. Check ctx.signal before side effects.
    // Return nothing (all done), one outcome for all, or { [event.id]: outcome }.
  },
});

// In any handler, instead of doing the work inline:
await enqueueAndNotify(env.DB, env.AGENT_RUNNER, { source: 'github', sourceId: deliveryId, kind: 'webhook', payload });
```

Wrangler: bind `AGENT_RUNNER` to `AgentRunnerDO` (see `wrangler.toml.example`).

### How a run happens
1. A source calls `enqueueEvent` and then `notifyRunner` (`enqueueAndNotify` does both). The runner for that principal, `idFromName(principal)`, sets an alarm `debounceMs` (default 2 s) after the **first** notify. Later notifies never push it back. This makes a burst of events one run.
2. The alarm calls `runUntilIdle`. Each run is `drainOnce`: claim up to `batchLimit` events, call `handle` once, then settle each event. It repeats until nothing is ready. It stops early, setting the next alarm for now, when either limit is hit:
   - `maxRunsPerAlarm` runs (default 5);
   - `runDeadlineMs` has passed (default 10 min). No new run starts after it.
3. The runner then sets its next alarm for `nextReadyAt`: the earliest retry backoff or claim lease that could lapse. A crashed run's events therefore come back without any outside poke. Only after the next alarm is set does it store `/status` and call `onResult`, which gets `onResultTimeoutMs` (default 5 s). A slow or hanging log sink therefore can't strand the next wake-up.

Durable Object alarms never overlap, so a principal has at most one active run. Events that arrive mid-run wait for the next run, which starts as soon as this one ends. Folding them into the current run, or interrupting it, is not supported yet.

**Time limit.** Cloudflare limits how long an alarm handler can run (15 min when this was written). `runDeadlineMs` stops a wake-up from starting another run near that limit, but it can't interrupt a run in progress. Keep one `handle` call well under the limit: split long work into several events, or make the handler stop at a checkpoint and return `retry`. If the platform kills a run, its events stay claimed until their lease lapses. They are then re-run, so side effects should be idempotent.

**Failures.** The alarm never throws. If anything fails (D1 down, a missing database, a bug), the error goes into `/status` (`ok: false`, with the platform's `retryCount`), and the runner sets its own alarm `errorBackoffMs` (default 60 s) later. It doesn't depend on the platform's limited alarm retries. Invalid configuration (`batchLimit`, `leaseMs`, etc.) throws when `createAgentRunnerDO` is called, not on every alarm.

### Outcomes
| Handler result | Effect |
|---|---|
| returns nothing (`undefined` or `null`) | every event `done` |
| `{ status: 'done' }` / `'failed'` / `'deferred'` / `'retry'` | applied to every event |
| `{ [eventId]: outcome }` | per event. An event missing from the map, or mapped to an invalid outcome, is **retried**, not dropped. |
| throws, or returns anything else (a string, a number, an array, an outcome missing its `error`/`reason`) | every event retried with the error, which is also recorded in the summary (a final failure once `max_attempts` is used) |

While `handle` runs, the lease is renewed every `leaseMs / 3`. `ctx.renew()` renews it on demand. `ctx.signal` aborts once the run holds none of its events; stop side effects when it does.

The runner owns settling. `handle` doesn't get the claim ID and must not call `completeEvent`, `failEvent` or `deferEvent` itself; it returns outcomes instead.

Summary counts:
- `lost`: a settle refused because the claim was lost.
- `settleErrors`: a settle that threw (D1 failed mid-batch). The runner keeps settling the rest. That event stays claimed until its lease lapses, then is reclaimed and run again.

`GET /status` on the DO returns the principal, the next alarm, and the last alarm's totals and errors. `onResult` receives every alarm's full result, for logging.

### Principals
A principal name doubles as the runner's Durable Object name. Every inbox function and the runner check it against one pattern, `PRINCIPAL_PATTERN` (`^[\w.@:-]{1,128}$`), so an event can never be stored under a name no runner accepts. `enqueueAndNotify` checks it before writing anything. An empty or missing principal is `'operator'`.

### Safety net
A lost notify (for example, the Worker failing between the insert and the notify) leaves an event pending with no alarm. Have your hourly cron call `notifyRunner` for each active principal, so nothing waits longer than an hour.

## Timers

`@stackbilt/aegis-core/kernel/timers` (step 4). A timer is a row in `agent_timers` that becomes an inbox event when it's due. The scheduler only inserts into `agent_events`; it never starts work itself.

- **One-shot timers** (`rrule` null) fire once and are then `done`. Use them for follow-ups the agent sets for itself.
- **Recurring timers** take a small RRULE subset: `FREQ=MINUTELY|HOURLY|DAILY|WEEKLY` with an optional `INTERVAL` (1–1000), at least 5 minutes apart. After each fire the timer moves to the first occurrence after now, keeping its phase in UTC. `DAILY` and `WEEKLY` are fixed 24 h and 7 d periods, so local wall-clock times shift by an hour across DST. Missed occurrences are skipped, not replayed. A recurring timer whose rule stops parsing is retired (`done`) and reported.
- **Exactly once per occurrence.** Each fire is one `db.batch()`:
  - It inserts the event (`source = 'timer'`, `sourceId = "<timer id>@<due_at>"`) only while the timer is still active at that occurrence, so a cancel that lands mid-run wins.
  - It compare-and-sets the timer row to its next occurrence.
  - The batch commits both or neither. A second scheduler on the same occurrence changes nothing.
  - `fireDueTimers` returns only principals with a new event. If a notify fails, the runner learns about the event through its next alarm or notify (see [Safety net](#safety-net)).
- **Due dates.** `due_at` is stored as ISO text and compared as text, so a timer's due date must fall between 1970 and 9999.
- **Caps.** Each principal can hold at most a set number of active timers per creator: `agent` 20, `operator` 200, `system` 500. The defaults can be overridden. The check and the insert are one statement.
- **API.** `createTimer`, `cancelTimer`, `listTimers`, `fireDueTimers({ now, limit })` and `nextOccurrence`. `fireDueTimers` returns the principals that got a new event, so you can notify their runners.
- **Wiring is opt-in.** Nothing in core fires timers on its own.
  - Add `createTimerSchedulerTask({ notify: (env, p) => notifyRunner(env.AGENT_RUNNER, p) })` to `createAegisApp({ scheduledTasks })`. Timers then fire within one scheduler tick of their due time; the core cron is hourly.
  - Or call `fireDueTimers` from your runner's alarm for tighter timing.
- **Agent tools.** `FOLLOWUP_TOOLS` (`set_followup(due_at, note, ref)`, `cancel_followup(id)`) and `handleFollowupTool(db, name, input, { principal })`.
  - Follow-ups are one-shot `followup` events, at most 365 days ahead, and `due_at` needs a timezone.
  - An agent can cancel only its own follow-ups.
  - The tools aren't added to any context by default; give them to the runs that should have them.
- Existing databases need `migrations/0006_agent_timers.sql`.

## Approvals

`@stackbilt/aegis-core/kernel/approvals` (step 2). When a run wants to make a tool call it may not make on its own, the call waits for the operator. What waits is the **single tool call, not the session**. On approval, core runs that one call with the stored input and puts the outcome in the inbox as a `tool_result` event. A fresh run then handles that event. Nothing resumes mid-loop.

```ts
import { requestApproval, approvalOutcome, withApprovals } from '@stackbilt/aegis-core/kernel/approvals';
import type { RunOutcome } from '@stackbilt/aegis-core/kernel/runner';

export const AgentRunnerDO = createAgentRunnerDO<Env>({
  handle: withApprovals(
    { db: (env) => env.DB, tools: { merge_pr: async (input, ctx, env) => mergePr(env, input) } },
    async (events, ctx, env) => {
      const outcomes: Record<string, RunOutcome> = {};
      for (const event of events) {
        outcomes[event.id] = { status: 'done' };
        if (event.source === 'approval' && event.kind === 'tool_result') { /* event.payload.tool_result: { status, result | error, tool, input, note } */ continue; }
        // ... when the agent wants a gated call while handling this event:
        const req = await requestApproval(env.DB, { eventId: event.id, principal: ctx.principal, runId: ctx.runId,
          tool: { name: 'merge_pr', input: { repo, pr } }, summary: `Merge ${repo}#${pr}: CI green, 2 approvals` });
        outcomes[event.id] = approvalOutcome(req); // 'deferred' while pending; 'done' if a retry finds it already decided
      }
      return outcomes;
    }),
});
```

1. **Ask.** `requestApproval` stores the exact tool name and input under a new token, and writes an `[APPROVAL NEEDED]` agenda item. The event must be `claimed`, meaning a run holds it. Which claim holds it isn't checked.
   - `approvalOutcome` parks the event as `deferred`.
   - A retried run that asks for the same call on the same event gets the same token back (`duplicate: true`, with its current `status`). If that request was already decided or expired, `approvalOutcome` returns `done`: the result is already on its way as a `tool_result` event, so there's nothing to wait for.
   - Reusing an explicit `requestKey` for a different call on the same event throws.
   - An event that asks for several calls stays `deferred` until none of its approvals is pending. Each call still produces its own `tool_result` event.
   - A request stays `pending` until it is decided or expires, even if its event later settles without it (for example, a retry that chose not to ask again). Approving it then still runs the call.
2. **Decide.** `decideApproval(db, token, { decision: 'approve' | 'deny', note })` is the only way to decide. It's used by the operator routes (`createApprovalRoutes`: `GET /api/approvals`, `POST /api/approvals/:token/approve|deny`) and the MCP tools (`APPROVAL_OPERATOR_TOOLS`, `handleApprovalOperatorTool`). The decision, the event it produces and closing the asking event commit in one `db.batch()`. Closing moves the event from `deferred` to `done` once none of its approvals are pending, and only if it was deferred for an approval.
   - A token decides once. A reused token gets `already_decided` (409), an unknown one `not_found` (404), and one past `expires_at` (default 7 days, at most 30) gets `expired` (410). None of them changes anything, except that an expired request is marked `expired` and gets its refusal.
   - Approve enqueues an `approval` event. Deny enqueues the refusal directly as the `tool_result` event (`status: 'denied'`), and nothing runs.
3. **Run the call.** `withApprovals` wraps your handler. It takes `approval` events out of the batch and runs the stored call with your executor for that tool name. It only ever uses the stored input, never anything in the event. Your handler gets every other event, including `tool_result`.
   - **At most once.** The approval moves `approved` → `executing` before the call. If the run dies mid-call, the retry finds `executing`, does not call the tool again, and reports `failed` with "outcome unknown". If the first call does finish later, its result or error is still added to the approval row for the operator, but the agent has already been told "outcome unknown".
   - A tool that throws, or has no executor in `tools`, ends as `failed` with the error.
   - The `approval` and `tool_result` events this module enqueues get 20 attempts, not the inbox default of 3.
4. **Result.** Every request ends in exactly one `tool_result` event (`source = 'approval'`, `sourceId = "<token>:result"`), with `status` `executed`, `failed`, `denied` or `expired`. An approval event can still fail for good, for example when its last attempt dies mid-call. When that happens, the sweep below finishes the request as `failed`: "outcome unknown" if the call had started, "did not run" otherwise. That case relies on the sweep running.

**Sweep.** Run `expireApprovals()` regularly, or add `createApprovalExpiryTask({ notify })` to `createAegisApp({ scheduledTasks })`.
- It expires overdue requests and sends each one's refusal. Without it, a request expires only when someone tries to decide it, and `GET /api/approvals` keeps listing it as `pending` until then; check `expiresAt`.
- It also finishes approved requests whose approval event failed for good.

**The agenda item is only a notification.** Resolving or dismissing it, by hand, through the agent's agenda tool or through dreaming's agenda triage, never approves anything. It doesn't use the `[PROPOSED ACTION]` prefix, so it isn't offered as "approve N" in chat. Never give the operator routes or tools to an agent: an agent that can call them can approve its own requests.

**Notify.** Pass `notify` to `createApprovalRoutes` (e.g. `(env, p) => notifyRunner(env.AGENT_RUNNER, p)`) so the decision is handled at once. Otherwise it waits for the runner's next wake-up (see [Safety net](#safety-net)).

Nothing in core asks for approvals or runs approved calls until you wire `withApprovals` and the routes in. Existing databases need `migrations/0007_agent_approvals.sql`.

## Outbox

`@stackbilt/aegis-core/kernel/outbox` (step 3). Runs don't send messages themselves. They queue them, and a dispatcher sends them with rate limits, quiet hours and digests. **A run that queues nothing is silent, and silent is the default.**

```ts
import { withOutbox, createOutboxDispatchTask, type OutboxRunContext } from '@stackbilt/aegis-core/kernel/outbox';
import { createEmailSender } from '@stackbilt/aegis-core/kernel/outbox-senders';

// Outbox outside, approvals inside.
handle: withOutbox({ db: (env: Env) => env.DB }, withApprovals({ db: (env: Env) => env.DB, tools },
  async (events, ctx: OutboxRunContext, env: Env) => {
    ctx.outbox.send({ eventId: events[0].id, channel: 'email', recipient: 'me@example.com', subject: 'Build failed', body: '…' });
  })),

// In createAegisApp({ scheduledTasks }), or call dispatchOutbox() from a more frequent cron:
createOutboxDispatchTask({ channels: (env) => ({
  email: {
    send: createEmailSender({ apiKey: env.resendApiKey, from: 'agent@example.com', allowedRecipients: ['me@example.com'] }),
    rateLimit: { max: 5, windowMs: 3_600_000 },
    quietHours: { start: 22, end: 7, timeZone: 'America/Chicago' },
    digest: true,
  },
}) })
```

### Queueing
- `ctx.outbox.send()` checks the message and holds it in memory. When the handler returns, the messages and the run's outcome commit in one `db.batch()`. If that fails, the runner retries the whole batch of events, so make the handler's other side effects idempotent.
- Each message answers one event, so `eventId` is always required. It is queued only if all of these hold:
  - the event's outcome isn't `retry`;
  - the run still holds the event's claim;
  - no earlier run queued messages for that event. So a re-run after a crash can't repeat them, even if it words them differently.
- A re-run can still send something new if the first run queued nothing for that event. If several events share one message, attach it to one of them. The re-run check is per event, so a re-run that picks a different event can repeat the message.
- A handler that throws queues nothing. So does an event that returns `retry` on its last attempt and fails; return `failed` if you want its messages sent.
- **Limits:** 50 messages per run, 16 KB per body, 200 characters per subject.

### Run outcomes
Each run that reaches the end of the wrapper gets one `agent_runs` row (read it with `listRuns`):

| Outcome | When |
|---|---|
| `ask` | the handler returned a deferral for an [approval](#approvals) on an event the run still held. Messages from the same run are still queued. |
| `send` | otherwise, at least one message was queued |
| `silent` | otherwise, including when the handler threw or the commit failed (`error` is set) |

- `requested` is how many messages the handler asked for, and `messages` is how many were queued.
- A run the platform kills can end without a row. So can a run whose commit fails, if recording the error fails too. Its events are re-run under a new run ID.

### Dispatching
`dispatchOutbox(db, { channels })` sends what's due, high priority first. It takes one message per principal and channel in turn.
- **`sendAfter`:** a message is never sent before its `sendAfter`.
- **Rate limit:** at most `max` attempts per principal and channel in any rolling `windowMs` (default 10 per hour, window at most 24 h). Retries and high-priority messages count. The limit is checked in the same statement that claims the message, so concurrent dispatchers can't exceed it.
- **Quiet hours:** only `high` messages go out. The rest wait.
- **Digests** (`digest: true`): two or more due `low` messages to the same recipient become one `normal` message. Each digest takes up to 20, and any others ready for that recipient wait for another digest instead of going out one by one (21 become 19 and 2). A `low` message goes out alone only if no other is ready to fold with it. The originals become `folded` and point to it through `digest_id`. Messages that have already been tried aren't folded. Digests aren't folded again, so when the rate limit is tight or the provider is down, several can be waiting to send.
- **Failures:** a failed attempt is retried after 1, 2, 4… minutes, up to 1 h apart (5 attempts by default). When attempts run out, or the sender throws `OutboxPermanentError`, the message becomes `failed`. In the same batch, it gets a high-priority `[MESSAGE FAILED]` agenda item. The agenda reaches prompts, so that item leaves out the recipient, the body and the error; the error is on the outbox row.
- **Unconfigured channels:** their messages stay `pending` and are reported in `unroutable`. `createOutboxDispatchTask` throws for those, for final failures and for database errors, so they show in `task_runs`.
- **Time limits:** each send gets `sendTimeoutMs` (default 30 s, at most 2 min). No new send starts after `maxDurationMs` (default 60 s). Each send also makes about four D1 calls, so keep `limit` (default 50) within your plan's per-invocation limits: hitting one between a send and saving its result can cause a resend.

**Delivery is at least once.** If a dispatcher dies, a send times out, or recording the result fails, a message that was delivered can be sent again. Every attempt uses the same `idempotencyKey`, the message ID, so pass it to the provider. If the last attempt is interrupted, the message fails with "delivery unknown".

The core cron is hourly, so `createOutboxDispatchTask` can deliver up to an hour late, and retries wait for the next tick. Call `dispatchOutbox` more often if you need faster delivery.

### Senders
The agent chooses each message's recipient, so a sender must never deliver to an address just because the agent gave it. The senders in `kernel/outbox-senders` only deliver to recipients the operator configured:

| Sender | `recipient` is | Limited to |
|---|---|---|
| `createEmailSender` (Resend, plain text) | an email address | `allowedRecipients` |
| `createWebhookSender` | an endpoint name, never a URL | `endpoints` (https only, redirects not followed) |
| `createChatSender` | a conversation ID | conversations whose `user_id` is the principal (or what `userId` maps it to) |

- The email and webhook limits belong to the sender, not the principal. Principals that share a channel can reach the same recipients; give them separate channels if they shouldn't.
- Network errors, timeouts, 408, 409, 425, 429 and 5xx are retried. Any other HTTP error is permanent.
- Resend remembered idempotency keys for 24 h when this was written. A retry later than that can deliver twice.
- The chat sender stores the message but doesn't push it to connected clients.

### Eval
`evaluateOutbox(handler, cases, ...args)` (`kernel/outbox-eval`) replays recorded events through your handler and reports messages sent, unnecessary messages and missed messages. It applies the same message validation and `retry` filtering as `withOutbox`, but not the claim or earlier-run checks. It queues and sends nothing. Your handler still runs, so give it stub tools. Each case is one run's events plus the messages it should send; an empty `expect` means it should stay silent. For an example, see `web/tests/fixtures/outbox-replay.json`.

Nothing in core queues or sends through the outbox until you wire it in. Existing databases need `migrations/0008_agent_outbox.sql`.

## Scheduled tasks and agent messages

`@stackbilt/aegis-core/kernel/scheduled-events` (step 5) moves work from the hourly cycle onto events. **It's opt-in, one task at a time.** Without it, every task still runs in the cycle.

```ts
import { createAegisApp } from '@stackbilt/aegis-core';
import { createAgentRunnerDO, notifyRunner } from '@stackbilt/aegis-core/durable-objects/agent-runner';
import { createTimerSchedulerTask } from '@stackbilt/aegis-core/kernel/timers';
import { createInboxForwardTask, withScheduledEvents } from '@stackbilt/aegis-core/kernel/scheduled-events';

const TIMER_TASKS = ['board-sync'];
const notify = (env: AppEnv, principal: string) => notifyRunner(env.agentRunner, principal);

export const AgentRunnerDO = createAgentRunnerDO<Env>({
  // Outside withOutbox() and withApprovals().
  handle: withScheduledEvents({ env: (env: Env) => buildEnv(env), tasks: TIMER_TASKS }, handler),
});

const aegis = createAegisApp({
  operator,
  eventTasks: [...TIMER_TASKS, 'inbox'], // the hourly cycle skips these
  scheduledTasks: [createTimerSchedulerTask({ notify }), createInboxForwardTask({ notify })],
});
```

Here, `AppEnv` is your `EdgeEnv` plus an `agentRunner` binding, set by your `buildEnv`. If you call `runScheduledTasks` directly, pass it `{ eventTasks }`.

### Tasks on timers
Create each task's timer **once** (not on every deploy, which would add duplicates):

```ts
import { createTimer } from '@stackbilt/aegis-core/kernel/timers';
import { SCHEDULED_TASK_EVENT } from '@stackbilt/aegis-core/kernel/scheduled-events';

await createTimer(env.db, {
  createdBy: 'operator', dueAt: new Date('2026-06-01T06:00:00Z'), rrule: 'FREQ=HOURLY;INTERVAL=2',
  eventKind: SCHEDULED_TASK_EVENT, eventPayload: { task: 'board-sync' },
});
```

- **`eventTasks` only stops the cycle running a task.** A listed task with no timer (or, for `inbox`, no forwarder) doesn't run. A task with a timer that isn't listed runs both ways. Manual runs still work either way.
- **Who can start a task:** only timers created by `system` or `operator`, and only for names in `tasks`. Any other `scheduled_task` timer event fails. A `scheduled_task` event that didn't come from a timer goes to your handler like any other event.
- **Tasks that must stay in the cycle:** listing one of these, or an unknown task, throws at startup.
  - `escalation` and `heartbeat`, because one passes its results to the other in memory.
  - Tasks that check the UTC hour or weekday themselves: `argus-heartbeat`, `cognitive-metrics`, `pr-ready`, `entropy`, `social-engage`, `argus-analytics`, `dev-activity`, `feed-watcher`, `cost-report`, `issue-proposer`, `reflection`, `operator-log`, `daily-digest` and `curiosity`. At any other time they do nothing but are still recorded as `ok`, so on a timer they could silently never run.
- **Timing:** a timer skips the cycle's own hour checks, but not a task's cooldown. If a timer fires during the cooldown, the task does nothing and is recorded as `ok`. The cycle runs heavy tasks in different hours to stay under Workers' limits, so stagger their timers too.
- **Backlogs:** if timers keep firing while the runner is down, each occurrence adds an event. They can all run back to back once the runner is back, even if the timers were staggered.
- **Results:** each run is recorded in `task_runs` and the audit chain, as in the cycle. A task that reports an error fails its event and isn't retried; the next occurrence runs as usual. If a run dies before its event is settled, the task can run again.
- **Audit chain:** if task runs overlap (the cycle, a runner or a manual run), their audit records can share the same previous hash, which forks the chain. Manual runs could already cause this, but timers make it more likely.

### Agent messages
`createInboxForwardTask` adds an `agent_message` event for each unread `agent_inbox` message to AEGIS. `withScheduledEvents` handles it like the hourly `inbox` task does, with these differences:
- **Retries:** an error is retried up to the event's `max_attempts`. The hourly task marks the message as read after its first error. After the last attempt, the message is marked as read and the event keeps the error. If the last attempt crashes, or can't build its env, read the message or mark it as read, the event fails but the message stays unread. It isn't forwarded again, and the forward task reports an error in `task_runs` every tick until you fix it (see below).
- **Duplicates:** a message that has already been read is skipped. A reply is saved together with marking the message as read, so a retry can't reply twice. A retry can still repeat other steps, such as recording a status update to memory.
- **Order:** messages are handled oldest first, by `created_at` and then `id`. A message being retried can end up after newer ones.
- **Principals:** forward to one principal only. Each principal gets its own event for a message.

To retry messages that are still unread after their events failed, fix the cause, then delete those events. The next tick forwards the messages again. Use the principal you forward to:

```sql
DELETE FROM agent_events
 WHERE principal = 'operator' AND source = 'agent_inbox' AND status = 'failed'
   AND source_id IN (SELECT id FROM agent_inbox WHERE (recipient = 'aegis' OR recipient = 'all') AND acked_at IS NULL);
```

Core doesn't create the `agent_inbox` table, so your deployment must. It needs `id TEXT PRIMARY KEY`, `sender`, `recipient`, `channel`, `msg_type`, `subject`, `body`, `created_at` (with a default) and a nullable `acked_at`. Adding the table also lets `agent-dispatch` start writing to it.

### Sharing a batch with your handler
- **If your handler throws,** only its own events are retried. Task and message events in the same batch still run. The error is saved on each retried event and logged with `console.error`, but it **isn't** in the runner's `/status` errors or `onResult` run errors. The retry and failure counts still are.
- **If the run dies,** nothing in the batch has been settled yet, so all of it can run again. Your handler runs first, so a task that kills the run can also make your handler's work repeat. Keep side effects idempotent; `withOutbox` already avoids repeating its messages.

## Not yet

- Folding events that arrive mid-run into the current run, or interrupting it
- Resuming a session mid-loop after an approval. By design, approvals resume at the tool call (see [Approvals](#approvals)).
- Sending core's own briefings and alerts through the outbox. They still send directly, even when their task runs from a timer.
- Pruning old `done`/`failed` rows, finished timers, and finished runs and outbox messages
