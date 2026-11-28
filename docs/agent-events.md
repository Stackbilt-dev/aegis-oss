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

## Not yet

- Folding events that arrive mid-run into the current run, or interrupting it
- Resuming deferred events from approvals (step 2)
- The outbox (step 3)
- Moving `inbox-processor` and scheduled plugins onto events and timers (step 5)
- Pruning old `done`/`failed` rows, and finished timers
