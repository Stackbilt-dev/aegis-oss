# Changelog

## 0.14.0 (2026-12-24)

Memory services can use either recall format, and `/health` shows when they stop answering. No migration. **Code that calls `recall()` directly may stop typechecking** (see Changed).

### Fixed
- **Memory services can return either recall format.** `recall()` may answer with a list or with `{ fragments: [...] }`. With the second, `/api/message` failed with `coreFragments.map is not a function`, and most other memory reads came back empty without an error. Any other format is now rejected and logged, without its contents.
- **Failed recalls are always logged.** Several callers ignored them.
- **Saving a `core` fact again replaces it in either format.** With `{ fragments: [...] }`, the duplicate check failed silently, so `recordMemory` stored a second copy that was not marked `core` and kept the old one. This release doesn't clean up copies already stored.

### Changed
- **`/health` reports whether the memory service answers in a known format.** Each request looks up one memory ID that doesn't exist, and waits up to 2 seconds. `/health` needs no login, so anyone who can reach it can trigger the lookup. It misses failures that affect only searches. The JSON has a new `memory` field: `ok`, `not_configured`, or `error` with a `reason` (`unknown_format`, `timeout` or `unavailable`). On an error, the top-level `status` is `degraded` instead of `ok`, and the page shows a warning. The HTTP status stays 200, and `/about` still shows its live numbers.
- **`MemoryServiceBinding.recall()` is typed as either format**, so code of yours that uses the result as a list no longer typechecks. Call `recallFragments(binding, tenantId, query)` from `@stackbilt/aegis-core/kernel/memory-adapter` instead. The new `MemoryRecallResponse` type is exported from the package root, `./core` and `./types`.

## 0.13.1 (2026-12-24)

Chat, dreaming and fact extraction use the newest messages of long conversations. No migration and no new exports, but prompts for long conversations change.

### Fixed
- **Long conversations use their latest messages.** `getConversationHistory` returned the first messages of a conversation, so chat stopped seeing recent turns after 4 to 10 messages. It now returns the latest ones, oldest first. This changes `/api/message`, `/api/message/stream`, the WebSocket chat, the `aegis_chat` MCP tool, and any code of yours that calls it. The history can now start with an assistant message. The built-in Claude and gpt-oss executors then put a short placeholder user line first (gpt-oss because its requests can move to Claude when Workers AI is failing). **If you call `getConversationHistory` yourself** and your provider needs a user message first, add one.
- **Dreaming reads the latest 40 messages of a thread.** It read the first 40, so a longer thread's recent messages were missed.
- **Text too long for the prompt loses its oldest messages, not its newest.** Dreaming (facts and persona) and conversation fact extraction kept the start. In dreaming, long threads now share the space, so later ones aren't dropped.
- **Messages saved in the same second stay in order** in `getConversationHistory`, dreaming and conversation fact extraction. Fact extraction read them backwards.

### Changed
- In long conversations, the router and composite prompts now include the new message twice: once in the history and once as the query. Short conversations already did this.

## 0.13.0 (2026-12-23)

### Added
- **Scheduled tasks and agent messages as events (`@stackbilt/aegis-core/kernel/scheduled-events`, #100 step 5).** Opt-in: without it, every task still runs in the hourly cycle.
  - **Tasks:** `withScheduledEvents({ env, tasks }, handler)` runs the core tasks you list when their timers fire. Only `system` and `operator` timers can start one. `createAegisApp({ eventTasks })` and `runScheduledTasks(env, { eventTasks })` make the cycle skip them. `escalation`, `heartbeat` and the 14 tasks that check the UTC hour or weekday themselves must stay in the cycle; listing one throws.
  - **Agent messages:** `createInboxForwardTask` turns each unread `agent_inbox` message into an event, oldest first, with retries. It reports an error if a message is still unread after its event failed. Core still doesn't create that table.
  - **Inbox replies (also in the hourly `inbox` task):** a reply is now saved together with marking its message as read, and only if it's still unread, so it can't be sent twice. See [docs/agent-events.md](docs/agent-events.md#scheduled-tasks-and-agent-messages).
- **Outbox for the always-on run model (`@stackbilt/aegis-core/kernel/outbox`, #100 step 3).** Runs queue messages instead of sending them, and a dispatcher sends them.
  - **Outcomes:** `withOutbox({ db }, handler)` adds `ctx.outbox.send()` and records one outcome per run in `agent_runs`: `send`, `silent` (the default) or `ask`. Messages and outcome commit together. A run that lost its claim queues nothing, and a re-run doesn't repeat messages an earlier run queued for the same event.
  - **Dispatcher:** `dispatchOutbox` and `createOutboxDispatchTask` handle `sendAfter`, rate limits per principal and channel, quiet hours, digests of low-priority messages, and retries with backoff. A message that fails for good gets a `[MESSAGE FAILED]` agenda item. Delivery is at least once, with the same idempotency key on every attempt.
  - **Senders (`./kernel/outbox-senders`):** email (Resend), webhook and chat. Each only delivers to recipients the operator configured.
  - **Eval (`./kernel/outbox-eval`):** `evaluateOutbox` replays recorded events and reports sent, unnecessary and missed messages.
  - **Types:** `withApprovals` now accepts a handler with an extended run context, so it can sit inside `withOutbox`.
  - **Opt-in:** nothing is wired by default, and existing briefings and alerts still send directly.
  - **Migration:** the new tables are in `schema.sql`; existing databases need `migrations/0008_agent_outbox.sql`. See [docs/agent-events.md#outbox](docs/agent-events.md#outbox).
- **Deferred approvals for the always-on run model (`@stackbilt/aegis-core/kernel/approvals`, #100 step 2).** A run can ask the operator to approve one tool call. On approval, core runs that call, at most once and with exactly the stored input. The outcome comes back to the agent as a `tool_result` inbox event that a fresh run handles. The session doesn't resume mid-loop.
  - **API:** `requestApproval` and `approvalOutcome` park the asking event as `deferred`. `decideApproval` decides a token once; a reused, unknown or expired token is refused. `withApprovals({ db, tools }, handler)` runs approved calls. `expireApprovals` and `createApprovalExpiryTask` expire overdue requests.
  - **Operator surfaces:** `createApprovalRoutes({ notify })` (`./routes/approvals`) provides `GET /api/approvals` and `POST /api/approvals/:token/approve|deny`. `APPROVAL_OPERATOR_TOOLS` and `handleApprovalOperatorTool` are the MCP equivalents.
  - **Results:** every request ends in exactly one `tool_result` event: `executed`, `failed`, `denied` or `expired`. This relies on the expiry sweep, which also finishes approved requests whose approval event failed for good.
  - **Agenda:** each request writes an `[APPROVAL NEEDED]` agenda item. It is only a notification; resolving or dismissing it approves nothing.
  - **Opt-in:** nothing is mounted or wired by default.
  - **Migration:** the new table is in `schema.sql`; existing databases need `migrations/0007_agent_approvals.sql`. See [docs/agent-events.md#approvals](docs/agent-events.md#approvals).
- **Contract invariants and state machines are enforced where the data is written (#75).** The new `contracts/enforce.ts` provides `enforceInvariants(contract, operation, entity)`, which throws a `ContractViolationError` that names each broken invariant, along with `invariantViolations()`. It also provides `sourceStates()`, `terminalStates()`, `sqlIn()` and `sqlNotIn()`, which build `UPDATE` guards from a contract's state machine, so a concurrent write can't slip between a read and the write. They are applied to all four `defineContract` domains:
  - **CCTask:**
    - `POST /api/cc-tasks/:id/start` now returns 404 for an unknown task. It returns 409 for a task that isn't pending, or for an unapproved `proposed` task, with `{ error: 'contract_violation', violations: [{ invariant: 'proposed_task_needs_approval', … }] }`. It used to mark any pending task running and always answered 200.
    - `POST /api/cc-tasks/:id/complete` returns 409 for a task that is already completed, failed or cancelled. It used to overwrite such tasks and could cascade-cancel their dependents. A pending task can still be completed, so a `/start` the task runner lost doesn't cause a re-run.
    - The sandbox executor no longer overwrites a cancelled task. When the executor or `/complete` already has a PR, its link is recorded on the cancelled row.
    - `scripts/taskrunner.sh` calls `/start` before any check that can report a result (repo resolution, the auth probe, the repo lock), and checks the response.
      - On any HTTP answer other than 2xx (409 when another runner took the task or it was cancelled or isn't approved, 404, 5xx), it skips the task: it doesn't run it or report a result.
      - Without this, a second runner's "Repo not found", "Auth preflight failed" or "Repo locked" result could become the task's final result.
      - When `/start` gets no HTTP answer at all, it carries on as before.
  - **Goal:** `updateGoalStatus()` follows the state machine and returns `true` when the goal changed, `false` when it didn't. Its return type changes from `Promise<void>` to `Promise<boolean>`. Repeating a transition (pausing a paused goal) now returns `false`, and MCP reports it as an error instead of a silent success. Completed and failed goals are final; pausing one used to clear `completed_at` and revive it. The `update_goal_status` tool and MCP `aegis_update_goal` report a refused change, and the MCP tool returns it as an error. A goal past its deadline is completed through the same guard.
  - **AgendaItem:** `resolveAgendaItem()` takes its guard from the contract and checks `resolved_has_timestamp`.
  - **MemoryEntry (insights):** promoting to `canonical` requires confidence ≥ 0.9. Every stage write (confirm, refute, promote) is guarded on the stage it read, and canonical entries can't be refuted.
- **Timers for the always-on run model (`@stackbilt/aegis-core/kernel/timers`, #100 step 4).** A timer becomes an inbox event when it's due; the scheduler only ever inserts into `agent_events`.
  - **Kinds:** one-shot timers (follow-ups) and recurring timers (`FREQ=MINUTELY|HOURLY|DAILY|WEEKLY;INTERVAL=n`, at least 5 minutes apart, missed occurrences skipped).
  - **Exactly once per occurrence:** each fire uses the inbox dedup, with `sourceId = "<timer id>@<due_at>"`.
  - **Caps:** active timers are capped per principal and creator (agent 20).
  - **API:** `createTimer`, `cancelTimer`, `listTimers`, `fireDueTimers` and `createTimerSchedulerTask({ notify })`, plus the agent tools `set_followup` and `cancel_followup` (`FOLLOWUP_TOOLS`, `handleFollowupTool`).
  - **Opt-in:** nothing in core fires timers or offers the tools until you wire them in, so existing deployments are unchanged.
  - **Migration:** the new table is in `schema.sql`; existing databases need `migrations/0006_agent_timers.sql`. See [docs/agent-events.md#timers](docs/agent-events.md#timers).
- **Run one scheduled task by name, now (#80).** `POST /api/scheduled-tasks/:name/run` runs a single core or extension task and returns `{ name, status, durationMs, error?, source }`. It returns 200 when the task succeeded, 500 when it threw, 404 for an unknown name, and 409 when two tasks share the name. `GET /api/scheduled-tasks` lists the names. Both routes sit behind the operator bearer token like every other `/api` route. A manual run skips the cron cycle's hour gates (for example issue-watcher's 2-hourly slot, the goals/self-improvement split, and an extension's `frequencyHours`/`utcHours`) but not a task's own internal gates (watermarks, once-a-day checks). It records a `task_runs` row exactly like a cycle run, and is handed to `ctx.waitUntil`, so a client disconnect doesn't cancel it at once. A fetch request has tighter time limits than a cron trigger, and `waitUntil` only extends about 30 s past a disconnect, so a task that runs long under cron can be cut off on a manual run. The bundled Worker mounts the routes. `createAegisApp()` mounts them only when you pass `buildEnv`, the same env builder your `scheduled` handler uses. A manual run must see the env cron sees: a task missing a binding it checks (the wiki binding consolidation uses, for example) would skip its work and still report `ok`.
  - In code: `runScheduledTask(env, name)` and `listCoreScheduledTasks()` from `@stackbilt/aegis-core/kernel/scheduled`, and `aegis.runScheduledTask(env, name)` on the app, which includes extension tasks and works with or without `buildEnv`.
  - Limits:
    - `status: 'ok'` means the task didn't throw. A task that gated itself off (watermark, once-a-day check) also returns `ok`, so check its effects, not only the status.
    - Nothing stops two runs of the same task overlapping (two requests, or a request and the cron tick). Tasks whose own check-then-act gates aren't atomic, such as the daily digest's cooldown, can then act twice.
    - Each manual run reads the audit-chain head itself, so one that overlaps a cron cycle can fork the chain.
  - Run alone, `heartbeat` runs without the stale agenda items that `escalation` hands it during a cycle.

### Changed
- Core scheduled tasks are now a named registry that the cycle runs by name. Cycle order and gating are unchanged. Each cycle now has its own error tracker and audit-chain head, where these used to be module globals, so a manual run overlapping a cycle in the same isolate can't clobber them.
- **Sandbox tasks need an acceptance block unless the operator queued them.** `acceptanceAdmissionError` used to require one only for `auto_safe`. Approved `proposed` tasks now keep their authority, often carry a prompt from an untrusted issue, and would otherwise run with no machine check, so `proposed` needs one too. MCP refuses to create a `proposed` `do_sandbox` task without a block. A pending one already in the queue fails at claim as `acceptance_missing`.
- **Approved proposed tasks can't run on repositories outside the home org.** The default `externalRepoPolicy` requires `operator` authority there, which approval no longer grants. Such a task is claimed and then fails as `external_repo_refused`, with a note to queue it again with operator authority. (The policy and home org live in the executor config, so approval can't check this earlier.)
- The sandbox claim is `claimNextSandboxTask` in `factory/claim.ts`, so it can be tested without the Workers runtime. The digest's task queries are `digestTasks(db, since)`.
- `schema.sql` adds `idx_task_runs_created` on `task_runs(created_at, task_name, status)`. Existing databases apply `migrations/0003_task_runs_created_index.sql`, then run `PRAGMA optimize` once. Every "last 24h" `task_runs` query was reading the whole table. In Stackbilt's deployment that was about 196k rows on each `/health` request, 1.72B rows read in 30 days. The `GROUP BY task_name` queries need the table statistics that `PRAGMA optimize` collects before they stop scanning.

### Fixed
- **The recall pipeline and the curiosity cycle count only archived sessions as past conversations.** Both search every notebook in the MindSpring workspace, so recall labelled wiki pages and exported facts "Prior conversation", and curiosity could report a fact that was already stored as a gap. Now only hits from the notebook titled `session_history` count; if you archive sessions under another title, they are no longer found. Both ask for 50 results instead of 5, because the others are dropped after the search, and still use at most 5. Failed searches, and searches where other notebooks took the places, are now logged.
- **The scheduler's task audit chain is recorded again (#107).** `task-audit.ts` writes a hash-linked record per scheduled task into `task_audit_chain`, but no schema created that table. On installs built from this repo, `getChainHead()` failed, the cycle turned auditing off, and nothing was recorded. `schema.sql` now creates the table, and existing databases apply `migrations/0005_task_audit_chain.sql`, which is safe to re-run and safe where a deployment already created the table. `getChainHead()` also breaks `created_at` ties by `rowid`. Without that, on a table lacking the new `(namespace, created_at)` index, a cycle that wrote many records in one second could hand the next cycle an older head and fork the chain. Each run's `task_runs` row and audit record go to D1 in one `db.batch()`, which counts as one query, so turning the chain on adds no per-task query against the Workers Free plan's 50-per-invocation limit. If the batch fails, the `task_runs` row is written alone and the chain head doesn't advance.
- **Approving a proposed task no longer makes it an operator task.** Approval (REST `POST /api/cc-tasks/:id/approve`, MCP `aegis_approve_cc_task` and `aegis_batch_approve`) rewrote `authority` to `operator`. The local task runner runs operator tasks in the operator's own checkout with no branch or PR, so approved work, often generated from untrusted issue bodies, ran there unisolated, and nothing afterwards showed it had started as proposed. Approval now keeps `authority = 'proposed'` and records `approved_at` and `approved_by` (`rest` or `mcp`); a task can be approved once. The task queue (`/next`), sandbox dispatch and the sandbox claim run proposed tasks once approved, and the runner keeps giving every non-operator task its own worktree and PR.
- Awaiting-approval listings (briefing, digest, task summary, dashboard) and the contract invariant `proposed_task_needs_approval` count only proposed tasks not yet approved. The shared conditions are `TASK_RUNNABLE_SQL` and `TASK_AWAITING_APPROVAL_SQL` in `schema-enums.ts`. The dashboard marks an approved task `[APPROVED]`, and `aegis_list_cc_tasks` returns `approved_at` and `approved_by`.
- `pnpm run setup` now applies `migrations/*.sql` after `schema.sql`, so re-running it on a database from 0.9.0 or later adds new columns. (On a database older than 0.9.0, `schema.sql` itself fails at `idx_cc_tasks_executor` before any migration runs; apply `migrations/0001_cc_tasks_executor.sql` by hand first.) A migration whose columns already exist (a fresh database, or a re-run) is reported as already applied.

### Removed
- The `/health` HTML route no longer runs `SELECT MIN(created_at) FROM task_runs`, and `HealthData.uptimeHours` is gone. The page never displayed the value, and the query read the whole table on every request.

### Upgrade
- **Required migrations.** A database created before 0.13.0 needs these six, in order, before you deploy 0.13.0. Fresh installs get all of them from `schema.sql`. `pnpm run setup` applies them for you; to apply them by hand, run `npx wrangler d1 execute <db> --remote --file=migrations/<file>` for each:
  1. `0003_task_runs_created_index.sql`, then run `PRAGMA optimize` once.
  2. `0004_cc_tasks_approval.sql`. Can't be run twice; see below.
  3. `0005_task_audit_chain.sql`. Safe to re-run.
  4. `0006_agent_timers.sql`, for timers.
  5. `0007_agent_approvals.sql`, for deferred approvals.
  6. `0008_agent_outbox.sql`, for the outbox and run outcomes.

  A 0.12.0 database with these applied has the same schema as a fresh 0.13.0 `schema.sql`. Without 0006–0008, the timer, approval and outbox APIs fail with `no such table`.
- Existing databases: apply `migrations/0004_cc_tasks_approval.sql` (adds `approved_at`, `approved_by`) before deploying. Until it is applied, the task queue, sandbox dispatch, briefing, digest, task summary and dashboard fail with `no such column: approved_at`. Fresh installs get the columns from `schema.sql`. The migration can't be run twice (SQLite has no `ADD COLUMN IF NOT EXISTS`). Tasks approved on earlier versions were already rewritten to `operator`; their original authority wasn't kept, so they can't be restored. Before deploying, review pending issue-derived tasks that may have been approved that way, and cancel them or set them back to `proposed`: `SELECT id, title FROM cc_tasks WHERE status = 'pending' AND authority = 'operator' AND github_issue_number IS NOT NULL`. Operator-created tasks can also carry an issue number, so check each one rather than updating them all.

## 0.12.0 (2026-11-16)

### Added
- **Agent event inbox (`@stackbilt/aegis-core/kernel/events`).** This is step 1 of the always-on run model (#100). Every source of work (chat, webhooks, timers, approvals, other agents) can now call `enqueueEvent()` and return instead of starting a run itself. A runner then takes the events in batches with `claimBatch()`, keeps them during a long run with `renewClaim()`, and settles each with `completeEvent()`, `failEvent()` or `deferEvent()`. See [docs/agent-events.md](docs/agent-events.md).
  - **Dedup:** `(principal, source, source_id)` is unique for the life of the row, so a redelivered webhook returns the existing event with `duplicate: true`, even after the first copy is done. The same source ID in two principals' inboxes is two events. Events without a `sourceId` are never deduped.
  - **Claiming:** a single `UPDATE … RETURNING` statement claims the oldest ready events for one principal (default 20, at most 100). Ready means pending and past `available_at`.
  - **Leases:** a claim holds its events until its own `lease_until` (default 10 min), so a caller passing a short lease can't take another claim's events. When a lease lapses (a crashed run), the events are reclaimed.
  - **Attempts:** each event stores its own `max_attempts` (default 3), so claiming and retrying always use the same limit. A lapsed lease with no attempts left is failed rather than retried forever.
  - **Fencing:** settling and renewing need the `claimId` from the claim. A run whose lease was taken over gets `false` (or `0` from `renewClaim`) and can't overwrite the newer run's result. This doesn't undo side effects the old run already caused.
  - **Retries:** `failEvent` puts the event back with a backoff (30 s × attempts) while attempts remain. `retry: false` fails it at once.
  - **Deferral:** `deferEvent` parks an event while a run waits on an approval, with its reason in `defer_reason`. Resuming the run arrives in a later step. `countOpenEvents` reports pending, claimed and deferred.
  - **Validation:** payloads must be JSON-serialisable and at most 256 KB. Non-finite limits, leases and attempt counts, and invalid dates, throw before touching the database.
- **`agent_events` table.** It is in `schema.sql` for fresh installs. Existing databases need `migrations/0002_agent_events.sql`.
- **Agent runner (`@stackbilt/aegis-core/durable-objects/agent-runner`, `…/kernel/runner`).** `createAgentRunnerDO({ handle })` returns a Durable Object class, one instance per principal, that drains the inbox.
  - **Waking:** sources call `enqueueAndNotify()` (or `enqueueEvent` + `notifyRunner`). The first notify sets an alarm 2 s out, so a burst becomes one run.
  - **Running:** the alarm runs `handle(events, ctx, env)` once per batch, renews the lease every `leaseMs / 3`, and settles each event from the handler's result. The handler doesn't get the claim ID and must not settle events itself.
  - **Handler results:**
    - Nothing (`undefined` or `null`) means all done. One outcome applies to all events, and a per-event map settles each one.
    - An event missing from the map, or mapped to an invalid outcome, is retried.
    - A throw, or any other result, retries every event and records the error.
  - **Settle failures:** a settle that throws is counted in `settleErrors`, and the rest of the batch is still settled.
  - **Rescheduling:**
    - The alarm repeats until the inbox is idle, up to 5 runs or 10 minutes (`runDeadlineMs`) per alarm, so it stays inside the platform's alarm time limit.
    - It then sets the next alarm from `nextReadyAt()`, so retries and crashed runs come back on their own.
    - The next alarm is set **before** `onResult` runs. `onResult` gets 5 s.
  - **Failures:** the alarm never throws. Errors go to `/status` with the platform's `retryCount`, and the runner sets its own retry alarm 60 s later. Invalid configuration throws when the class is created.
  - **Lease loss:** `ctx.signal` aborts when the run loses its lease.
  - **Status:** `GET /status` reports the last alarm's totals and errors.
  - **One run at a time:** alarms never overlap, so each principal has one active run.
  - See [docs/agent-events.md#runner](docs/agent-events.md#runner). The wrangler binding is in `wrangler.toml.example`, commented out.
- **`nextReadyAt(db, principal)`, `normalizePrincipal()` and `PRINCIPAL_PATTERN`** in `kernel/events`. Every inbox function now checks principals against `^[\w.@:-]{1,128}$`, which is the runner's own rule. An event can therefore never be stored under a name no runner accepts, and `enqueueAndNotify` checks before writing anything.

Not in this release: folding or interrupting runs when events arrive mid-run, timers, resumable approvals and the outbox (#100 steps 2–5). Nothing in core calls the inbox or the runner yet, so existing behaviour is unchanged.

## 0.11.2 (2026-11-13)

### Fixed
- **Scheduled LLM work no longer falls through to Anthropic.** `askWorkersAiOrGroq` (operator log, memory reflection, and the dreaming facts, persona, agenda-triage and pattern-synthesis passes) and the conversation-facts task sent their Workers AI fallback through `buildLLMProviderFactory`. That factory's chain appends every configured provider, so a failure there could go on to Groq again and then Anthropic. In one deployment that is out of credit, `operator-log` failed every day for a month with `Your credit balance is too low`, which hid the real errors. Both now call Groq and Workers AI directly through a new shared `askFreeLlm`, as #412 intended.
- **The real provider error is reported.** Errors are no longer swallowed, and the factory's isolate-wide circuit breaker is out of this path, so a later call in the same cron run can't report `Circuit breaker rejected request` in place of the cause. When both providers fail, the error names both causes, each cut to 300 chars, plus the prompt size.
- **Groq without AI Gateway.** A bare `groqBaseUrl` (`https://api.groq.com`, the default when no gateway is configured) was used without `/openai/v1`, so every request got `Unknown request URL`. This is fixed for these scheduled helpers only. Other Groq callers (router, executors) still go through `buildGroqFactory` with the base as given and are unchanged. AI Gateway bases (`…/groq`) work either way.
- **Prompts are bounded.**
  - Operator log: completed tasks, failed tasks and goal actions are capped at 20 rows each. Titles are cut to 120 chars, failed-task errors to 200, `task_pattern` to 120 and observed error strings to 160.
  - Memory reflection: the memory listing is cut at 24,000 chars.

### Behaviour change
- If both Groq and Workers AI fail, these tasks now fail (the dreaming passes return nothing). They no longer fall through to Anthropic, even in deployments that have Anthropic credit.

## 0.11.1 (2026-10-30)

### Fixed
- **0.11.0 failed the typecheck of a Worker built without the DOM types.** `settleWithin` passed a possibly undefined timer to `clearTimeout`, which the Workers types refuse. Core ships TypeScript source, so that error appeared in the consumer's own typecheck.

## 0.11.0 (2026-10-30)

### Added
- **Sandbox egress broker (opt-in).** With `egressBroker: true` and `BrokeredSandbox` exported as `Sandbox`, the container holds a placeholder instead of the GitHub token and its network is closed. A Worker-side handler attaches the real token and narrows what it allows by stage: private reads only for clone and bootstrap, nothing for the model and its tests, and one repository's write only for the executor's push. Other allowed hosts are read-only. A self-test fails the task unless a push and a registry write are refused by the policy and `example.com` doesn't answer with a 200, so it doesn't catch every open network. `createBrokeredSandbox({ extraReadOnlyHosts })` adds read-only hosts; don't subclass `BrokeredSandbox`. Off by default. See [docs/sandbox-executor.md](docs/sandbox-executor.md#egress-broker).

  Tested with a real token against GitHub through a throwaway Worker: clone, a 3 MB push, and refused pushes. That token was a short-lived Actions job token limited to one repository. Not yet run: `TaskExecutorDO` end to end with the broker, a long-lived credential, or private sibling repositories. A sibling's `npm ci` failed in one of six brokered runs, cause unknown.
- **A brokered push can only update the task's branch to the executor's commit.** The handler reads the push's commands and refuses anything else, so a process left running in the container can't use the push window to push other work. Each change of access while the task runs is also checked from inside the container. Egress closes when a task ends, but that step isn't checked. If its attempts fail and the container can't be destroyed, or a Durable Object is evicted mid-task, the last access stays open until the container's own `sleepAfter`.
- **Sandbox tasks read the repository's conventions.** On by default, with no executor setting: an empty `.agents/sandbox.md` turns it off for a repository. For home-org repositories, the task message includes `.agents/sandbox.md`, or else `AGENTS.md` and `CLAUDE.md`, fenced and with known key formats stripped. Each file adds up to about 6,000 characters, and case variants such as `agents.md` and `AGENTS.md` count separately. They are read right after the clone, so an install script can't change the text in the message, though the agent's `read_file` still sees the tree after install. A file over 6,000 characters becomes an outline of its headings. Fork-mode tasks, and home-org repositories that are forks, don't get this, because the content comes from upstream. This has not yet run against a real model. See [docs/sandbox-executor.md](docs/sandbox-executor.md#repository-conventions).

### Changed
- **The sandbox executor publishes with git hooks and `core.fsmonitor` disabled**, so neither can run from the repository's `.git` during publication. This is on for every task, so a repository's pre-commit formatter, such as one set up with husky, no longer runs on task commits. Other `.git/config` settings can still run code during publication, such as `gpg.program` or a clean filter.
- **Harness text kept in artifacts also strips Anthropic and AWS key formats.**

### Fixed
- **The sandbox executor releases its container when a task ends.** A finished task's container stayed resident for `sleepAfter` (30 minutes), so the first task past `max_instances` in that window failed with `RPCTransportError: 503`. The release is bounded, so a hung teardown can't hold up the next task. This is on for every task. Containers from a Durable Object evicted without recovering still wait out `sleepAfter`.
- **A sandbox task fails if `HEAD` moved.** Acceptance checks read the index against `HEAD`, so a commit made in the container, by an install script or a test, passed them unseen and was then pushed. The task now fails if `HEAD` differs from the cloned commit by the end of those checks. A process left running can still commit after that. The staged diff also ignores replace refs now. **These checks read `.git` in the container, which code that ran there can write to, so they can still miss a change** (for example with `.git/info/attributes`). Each report of passed checks now says so: review the pull request's diff.
- **Diffs the executor keeps ignore diff drivers,** so `diff.external` or a textconv in `.git/config` can't forge `diff.patch`. Other settings can still change that diff, and so the branch name derived from it. A setting in `.git/config` can still send the push to another host; without the broker, that includes the real token. See [docs/sandbox-executor.md](docs/sandbox-executor.md#egress-broker).
- **Failed sandbox tasks keep their evidence.** A failed task saves its edits as `diff.patch` before the container goes (a commit made in the container is included only when the `HEAD` check is what failed the task), and bootstrap output keeps the end of a long log, where an install's error is.

## 0.10.1 (2026-10-16)

### Removed
- **The `merge_pull_request` LLM tool.** It was in `GITHUB_TOOLS`, so every tool-using dispatch offered it, including the scheduled goal loop, whose goals read issues, PR bodies and comments anyone can write. Only prompt text told the model not to merge, so an injected "merge PR #N" could merge with no person involved. `mergePullRequest()` is removed from `github.ts` too, so nothing in core can merge a PR. Merge on GitHub.

### Fixed
- The dashboard's PR link, the daily digest email, the re-entry briefing, the reflection email and decision-doc timelines showed `pr_url` with the `/closed` (or older `/merged`) tracking suffix the PR heartbeats append, which 404s on GitHub. They now strip it (`lib/pr-url.ts`).

## 0.10.0 (2026-10-16)

### Breaking
- **PR auto-merge is removed.** The `pr-automerge` heartbeat merged completed docs/tests/research task PRs, and its CI gate read only the legacy combined-status API, which doesn't include GitHub Actions check runs and reports `pending` with zero statuses on an Actions-only repo. That was treated as "no CI configured", so a PR whose checks all failed could be merged. Four review rounds on a hardened gate showed that no file category is safe to merge by rule without branch protection: docs steer later agents (`CLAUDE.md`, `AGENTS.md`, prompts, skills), Markdown is served as pages on some sites, and a new test file is code that runs in CI next to deploy credentials. A human merge is the control.

### Added
- **PR ready flag** (`pr-ready` heartbeat, every 2 h). It labels a completed task's PR `aegis:ready-to-merge` when:
  - it is open, comes from an `auto/` branch in the same repo, and targets the repo's default branch;
  - GitHub reports it mergeable;
  - it doesn't touch `.github/` (checked case-insensitively, including the old path of a rename), since a PR that edits its own workflows decides which checks run on it;
  - on the head commit, every commit status is `success`, every check run completed and passing, and at least one GitHub Actions check run succeeded.
  Optional per-repo required checks (`integrations.github.prReady.requiredChecks`: `owner/name` → GitHub Actions job names) must each be successful Actions runs. Statuses and check runs are read up to 100 each; more is refused. A labelled PR that stops qualifying (for example a new commit fails CI), or that can't be re-checked, loses the label, and a label applied while the head moved is taken back off. The label means "CI reported green on the head commit at the last check": it can lag a push by up to one run (2 h), covers the newest tracked PRs, and CI is reported by code the PR can change (package scripts, test config), so re-check CI when merging. It applies to any completed task's PR, not only docs/tests/research. Up to 25 tracked PRs are re-evaluated per run, newest first; closed or merged PRs, and task rows whose `pr_url` isn't a GitHub PR, are marked done (`/closed`) and no longer read.
- `getCheckRuns()`, `getPullRequestFileDetails()`, `removeLabelFromIssue()`; `PullRequestStats.headSha`, `headRepo`, `baseDefaultBranch` and `labels`; `getCombinedStatus()` reads 100 statuses.

## 0.9.4 (2026-09-24)

### Added
- `npm run setup` sets up a deployment in one command. It checks the wrangler login, creates (or reuses) the D1 database, writes `wrangler.toml` from the example, applies `schema.sql`, deploys, sets a generated `AEGIS_TOKEN` after the deploy, checks `/health`, and prints the URL and token. `--dry-run` prints every command and changes nothing, `--name` skips the prompt, and it refuses to overwrite an existing `wrangler.toml` without `--force`. The pure helpers (config rendering, D1 id lookup, name validation) are tested against the committed `wrangler.toml.example`.

- Setup confirms the new token signs in, polling an authenticated route. A new secret takes about 10 seconds to reach the Worker, and the live test saw a 401 right after setting it.

### Changed
- The install step is `pnpm install`, and the docs now say so. A clean `npm install` fails on this dependency tree: npm 11's peer resolver crashes. The guide had said `npm install`. `ai` is now a direct dependency (`^6.0.208`, the version the lockfile already used) because `agents` requires `ai@^6`.
- The `dev` and `deploy` scripts call `npm run build:ui` instead of `pnpm build:ui`, so they don't depend on which tool runs them.
- Verified live: from a clean clone, `pnpm install --frozen-lockfile` then `pnpm run setup --name aegis-setup-canary` created the database, applied the schema (30 tables), deployed, set the token, and passed `/health`, on a real Cloudflare account. The canary was deleted afterwards.

## 0.9.3 (2026-09-24)

### Changed
- The sandbox executor's acceptance `tests` now accept `npx vitest run` and `yarn vitest run` as well as `pnpm exec vitest run`. That matches `@stackbilt/agent-acceptance`, so one contract can be checked by both the executor and the Action. Before this, a shared contract had to use pnpm, and the maintainer's Action workflow had to install pnpm just for it. Test commands also reject quotes, backslashes and brackets, like the Action's. The model's verification tool accepts `npx`/`yarn` `vitest` and `tsc`.
- README rewritten around verified work: the sandbox executor, the agent-acceptance Action, and a live example of both checking the same PR (stackbilt-admin/fork-canary#7). The runtime capabilities follow under "The agent runtime", and claims we couldn't verify ("26 scheduled tasks", "AI co-founder") are gone.

## 0.9.2 (2026-09-24)

### Added
- The sandbox executor links a published PR to its task's source issue. When a `cc_task` carries `github_issue_repo` and `github_issue_number`, the PR's first line is `Fixes #N` for an issue in the target repository, or `Refs owner/name#N` for one elsewhere. That makes GitHub close the issue on merge, and lets PR-side checks such as the agent-acceptance Action find the maintainer's contract in the issue. The new `issueReference` helper is exported from `@stackbilt/aegis-core/factory`.
- `aegis_create_cc_task` accepts `github_issue_repo` and `github_issue_number`, which must be given together.

## 0.9.1 (2026-09-24)

### Fixed
- `@stackbilt/aegis-core/factory` could not be imported outside the Workers runtime. It re-exported the executor Durable Object and `Sandbox`, which load `cloudflare:` modules, so any Node import failed: tests, scripts, and MCP handlers that only needed `parseAcceptanceSpec` or the repository policy. The classes moved to a new entry point, `@stackbilt/aegis-core/factory/executor`. `factory` is now runtime-neutral, and a test imports it under plain Node to keep it that way.
- **Migration from 0.9.0:** import `createTaskExecutorDO` and `Sandbox` from `@stackbilt/aegis-core/factory/executor` instead of `@stackbilt/aegis-core/factory`. The `TaskExecutorConfig` and `TaskExecutorEnv` types are still available from both.

## 0.9.0 (2026-09-24)

### Added
- **Sandbox task executor** (`@stackbilt/aegis-core/factory`), ported from the Stackbilt reference deployment, where it has delivered acceptance-gated PRs including one to a repository outside its org.
  - It runs a `do_sandbox` cc_task in a Cloudflare Sandbox container with a bounded Workers AI tool loop.
  - It checks the result against the task's ` ```acceptance ` contract using facts the executor gathers itself (staged diff, file contents, a vitest re-run with a JSON report).
  - It publishes a PR only when every check passes. Branches are named after the diff, so an identical re-run attaches to the open PR instead of duplicating it.
  - Fork mode handles `owner/name` repositories outside `homeOrg`.
  - Configured through `createTaskExecutorDO({ homeOrg, gitIdentity, model?, bootstrap?, verificationCwd?, externalRepoPolicy? })`.
  - Opt-in through `taskExecutorDispatchPlugin` (heartbeat dispatch) and `taskExecutorRoutes` (`/api/task-executor/{run,status,artifacts}`).
  - The container config ships commented out in `wrangler.toml.example`, with `Dockerfile.sandbox`, so the default deploy is unchanged: free tier, no Docker. Guide: `docs/sandbox-executor.md`.
- `cc_tasks.executor` (`claude_code` | `do_sandbox`, default `claude_code`). Existing databases apply `migrations/0001_cc_tasks_executor.sql`, the first numbered migration; existing rows keep `claude_code`.
- `aegis_create_cc_task` accepts `executor`. For `do_sandbox` it rejects a malformed acceptance block, and it rejects `auto_safe` tasks that lack one.
- Optional `TASK_EXECUTOR` binding on `Env`, mapped to `EdgeEnv.taskExecutor`.

### Changed
- `@stackbilt/llm-providers` `^1.6.4` → `^1.21.0` (tool calling for the executor). New dependencies: `@cloudflare/sandbox` `0.12.1`, pinned to match the container image tag, and `@cloudflare/shell` `^0.4.0`.
- `src/version.ts` said 0.8.6 through the 0.8.7 and 0.8.8 releases. It now tracks `package.json`.

## 0.8.8 (2026-09-24)

### Fixed
- `runEntropyDetection` inserted a text `id` into `digest_sections`, whose `id` is database-assigned; every other writer omits it. The entropy digest row now lets the database assign its id.
- `detectLlmTraceAnomalies` selected `json_extract(summary, '$')`, which throws on any episode whose summary isn't JSON (most of them), failing the whole query. The column was never read, so it's removed.
- Both fixes had been carried downstream as a pnpm patch in the reference deployment; they are upstreamed here so it can drop the patch.

## 0.8.7 (2026-07-01)

### Changed
- **Memory unification follow-up (aegis-oss#78)**: `consolidateEpisodicToSemantic` (`kernel/memory/consolidation.ts`) redesigned to write through `writeDreamFact()` (new `kernel/memory/dream-write.ts`) into the wiki's `dreams` scope, instead of writing raw fragments straight into the memory-worker fragment store — this was the deferred piece of the #457 wiki unification the original decision doc flagged as needing design work. Consolidation is now purely additive (extract 0-3 genuine facts per cycle, write each as its own dream page); the old ADD/UPDATE/DELETE-by-fragment-id model doesn't map cleanly onto wiki pages, so update/delete semantics are dropped in favor of the dreams lifecycle (promote on corroboration, archive if stale) already used by PRISM's cross-domain synthesis.
- Removed `publishInsightsFromMemory()` from `kernel/scheduled/consolidation.ts` — this CRIX insight-publishing step called `publishInsight()`/`validateInsight()` against a D1 table literally named `memory`, which is never created by any migration in this repo or in aegis-daemon. Every invocation was silently failing (caught and logged as a warning) on every consolidation cycle. `insights.ts`'s public API (`publishInsight`, `validateInsight`, `promoteInsight`, `listInsights`, etc.) is left intact as OSS surface for downstream consumers — only the internal, broken call site was removed.

### Added
- OTDD contract test suites for all five bounded contexts — AgendaItem (48 tests), CCTask (53 tests), Goal (65 tests), ExecutorRouter I1/I2 violation paths (4 tests), and MemoryEntry/CRIX pipeline (33 tests). Tests are derived directly from `.contract.ts` schema, state machine, invariant, and authority declarations with no mocks.

### Fixed
- `executor-router.ts` — added `isDefault?: true` to `ExecutorRoute` interface to match `ExecutorRouteShapeSchema` in the contract; removes TS2353 on the `workers_ai` route.
- `workers-ai-chat.ts` — narrowed `Ai.run()` overload cast via explicit function-signature cast to resolve TS2769/TS2352; removes the `as Record<string, unknown>` workaround that leaked the intersection mismatch.
- `kernel/memory/agenda.ts` — `resolveAgendaItem` now adds `AND status = 'active'` to its UPDATE and throws when 0 rows are affected, enforcing the contract's terminal-state invariant for `done` and `dismissed`.

## 0.8.0 (2026-06-02)

### Added
- Vite-built embedded web console served through the Worker `ASSETS` binding, including text chat, conversation history, health summary, and a voice panel using `@cloudflare/voice/react`. (aegis-oss#40)
- `AegisVoiceAdapter` standalone Worker export and Agents SDK `/agents/aegis-voice-adapter/operator` routing for Cloudflare-native voice calls. (aegis-oss#40)
- Built `public/` SPA assets in the package so a fresh checkout can deploy a working console without a private Stackbilt UI dependency. (aegis-oss#40)

### Changed
- `npm run deploy` and `npm run dev` now build the embedded UI before invoking Wrangler, and `wrangler.toml.example` includes `ASSETS`, `CHAT_SESSION`, `AegisVoiceAdapter`, `DB`, and `AI` bindings.
- The browser console uses Workers AI for its base chat path and treats Claude/Groq keys as optional executor upgrades.

### Fixed
- `/agents/*` voice routes now enforce the same `AEGIS_TOKEN` via bearer header, cookie, or query token before reaching the Agents SDK router.
- HTTP message routes skip Groq title generation when `GROQ_API_KEY` is unset.

## 0.7.0 (2026-06-02)

### Added
- `cli/aegis.mjs` and the `aegis` package binary, including quick-start connection handling and executor override support for terminal demos. (aegis-oss#55)
- `/chat/ws`, `ChatSession`, and `ChatSessionAuth` primitives for websocket-backed chat sessions, plus schema/configuration docs and tests. (aegis-oss#55)
- Standalone chat shell UI support and a disambiguation firewall for safer routing and demo-path trust hardening.

### Changed
- Migrated the remaining in-repo LLM inference paths through `@stackbilt/llm-providers`: Claude executor, dynamic tools, Groq helpers, Workers AI helper fallbacks, composite execution, and the last raw Groq logprobs path. (aegis-oss#24)
- Hardened digest delivery, grounding dispatch, and grounding-gap persistence so failed or missing evidence is recorded more consistently.

### Fixed
- Restored the release workflow's npm publish auth fallback while preserving trusted publishing support. (aegis-oss#51)

## 0.6.5 (2026-06-02)

### Fixed
- `auth.ts` — the bearer-token login form now renders for **any** HTML navigation (GET request with `Accept: text/html`) instead of a hardcoded `'/chat' | '/overworld' | '/console'` path list. Path-agnostic, so downstream variant pages (e.g. the daemon's `/lite` mobile surface) get the fresh-device login form for free with no core-side route coupling. Non-HTML (fetch/XHR) requests still get a JSON 401. (aegis-oss#50)

## 0.6.4 (2026-05-19)

### Added
- `kernel/scheduled/curiosity.ts` — new `'conversation_gap'` source type (7th in `CuriosityCandidate['source']` union) surfaces consolidation pipeline gaps alongside knowledge gaps; MindSpring fanout (up to 3 parallel queries with 1.5s timeout, threshold 0.5) identifies topics with ≥1 conversation match but ≤2 MW entries; `thinTopicSeeds: string[]` collector preserves raw MW topic strings before wrapping in question format

## 0.6.3 (2026-05-08)

### Changed
- All executor LLM calls now routed through `@stackbilt/llm-providers` `LLMProviderFactory` — eliminates hand-rolled inference in `executeGroq`, `executeWorkersAi`, and `executeGptOss` (Phase D.1–D.5)
- `executeGptOss` two-phase tool loop migrated to factory: `LLMMessage[]` message format, cost from `result.usage.cost`, `topP`/`frequencyPenalty` forwarded via new `LLMRequest` fields
- `kernel/executors` now exports `EXECUTOR_FNS` — uniform `(intent, env) → {text, cost}` dispatch map for groq, workers_ai, gpt_oss, claude; powers route-driven dispatch in `dispatch.ts`
- `dispatch.ts` switch collapsed: groq/workers_ai/gpt_oss/shadow-exploration cases replaced by `EXECUTOR_FNS` lookup; explicit branches kept only for claude/claude_opus failover, composite, direct, claude_code, tarotscript
- New: `kernel/executor-router.ts` — `EXECUTOR_ROUTES` catalog (provider, model fn, fallback chain) for all 7 LLM executors; `getExecutorRoute()` helper
- New: `kernel/provider-factory.ts` — `buildLLMProviderFactory(env)` wraps `@stackbilt/llm-providers` with EdgeEnv bindings

### Exports (aegis-oss#43)
- `@stackbilt/aegis-core/kernel/provider-factory` — `buildLLMProviderFactory(env)` now a named subpath import
- `@stackbilt/aegis-core/kernel/executor-router` — `EXECUTOR_ROUTES`, `getExecutorRoute`, `ExecutorRoute`, `LLMExecutor` now importable by consumers

### Dependencies
- `@stackbilt/llm-providers` bumped to `^1.6.4` (published):
  - `gpt-oss-120b` cost rates fixed: `$0.35/$0.75 per MTok` (was `$0.0008/MTok` placeholder)
  - `topP` and `frequencyPenalty` added to `LLMRequest`; forwarded as `top_p`/`frequency_penalty` by the Cloudflare provider

## 0.6.2 (2026-05-07)

### Added
- `kernel/patterns` — convergence pattern contracts (P1 `PositionalDispatch`, P7 `TieredExecution`); exports `POSITIONAL_DISPATCH_PATTERN_ID`, `TIERED_EXECUTION_PATTERN_ID`, and their `*_CONTRACT_VERSION` constants; consumer repos import the interface for structural-compat tests

## 0.6.1 (2026-05-07)

### Changed
- `Executor` union extended with `'cerebras_mid' | 'cerebras_reasoning'` — unblocks daemon shadow collapse; `EXECUTOR_ATTACHMENTS` in `kernel/memory/blocks` maps both to `CORE_BLOCKS`

## 0.6.0 (2026-05-07)

### Added
- `kernel/grounding/verify` — `verifyAgendaClaim`, `verifyTaskClaim`, `verifyWikiPageClaim` (aegis-oss#34 PR 3)
- `kernel/grounding/fanout` — `extractEntities`, `groundIntent`, `summarizeGrounding`, `formatGroundingBlock` (entity grounding fanout without BizOps leg)
- `kernel/grounding/fabrication-detector` — mutation-claim v1 + referential-claim v2 post-pass; `pattern_id` verification skipped in core (catalog is consumer-specific)
- `kernel/grounding/semantic-sanhedrin` — Workers AI wiki-contradiction gate (aegis#573)
- `kernel/grounding-layer` — orchestrator: `augmentWithInsights`, `augmentWithEntityGrounding`, `augmentWithMemoryRecall`, `applyFabricationCheck`, `applyGapSignal`, `applyGroundingProof`
- `wikiBinding?: Fetcher` and `wikiToken?: string` added to `EdgeEnv` (required by grounding-layer)
- `grounded?`, `sources?`, `unknowns?`, `searched?`, `unverified_claims?` added to `DispatchResult`

### Notes
- Decision-entity fanout (BizOps `verifyDecisionClaim`) is omitted — daemon-specific; consumers compose at call site
- Circuit-breaker wrapping absent from this layer; consumers wanting auto-disable-after-N-failures compose at call site using `createResilience()` from `kernel/resilience`
- `pattern_id` verification skipped in `verifyReferentialClaims`; the convergence-patterns catalog lives in the daemon and is not generic
- No tests ported in this release

## 0.5.1 (2026-05-07)

### Changed
- Removed `court_card` from `EpisodicEntry` interface and `episodic_memory` schema — it is TarotScript/Stackbilt-specific, not generic agent framework content (scope creep from 0.5.0)

### Migration
- `episodic_memory` schema: if you applied 0.5.0's `court_card TEXT` column, drop it: `ALTER TABLE episodic_memory DROP COLUMN court_card` (SQLite 3.35+) or recreate the table

## 0.5.0 (2026-05-07)

### Added
- `kernel/memory-service` — `MemoryService` class and `memoryServiceFor()` factory ported from daemon (aegis-oss#34 PR 2)
- `recordGapSignal` / `clearGapSignal` added to `kernel/memory/procedural` and exported from `kernel/memory` index
- `gap_signal_count` / `gap_last_seen` columns added to `procedural_memory` schema
- `executor_config` column added to `episodic_memory` schema (parity with daemon)
- `EpisodicEntry` extended with `complexity_tier`, `executor_config` optional fields
- `ProceduralEntry` extended with `gap_signal_count`, `gap_last_seen` optional fields

## 0.4.0 (2026-05-07)

### Added
- `wiki/client` — EmDash CMS client ported from daemon; `WikiClientEnv.wikiBaseUrl` replaces hardcoded Stackbilt URL (configurable by consuming apps)
- `wiki/types` — `WikiScope`, `WikiType`, `WikiConfidence`, `WikiStatus` enums + all page/write/result interfaces
- Exported at `@stackbilt/aegis-core/wiki/client` and `@stackbilt/aegis-core/wiki/types`

## 0.3.0 (2026-05-07)

### Added
- ODD contracts for 4 core entities: `GoalContract`, `AgendaItemContract`, `CCTaskContract`, `MemoryEntryContract`
- Exported at `@stackbilt/aegis-core/contracts/{goal,agenda-item,cc-task,memory-entry}`
- Contracts use camelCase (ODD convention); existing snake_case D1 interfaces untouched
- `@stackbilt/contracts` and `zod` added as dependencies

## 0.2.0 (2026-05-07)

### Added
- `schema-enums` is now a public export (`@stackbilt/aegis-core/schema-enums`)
- Generic `ScheduledTaskPlugin<TEnv>` — consuming apps with extended `EdgeEnv` superset no longer need a cast wrapper; `scheduledTasks` accepts `ScheduledTaskPlugin<any>[]`
- Upstreamed generic enums from daemon: `JOB_STATUSES`, `TERMINAL_JOB_STATUSES`, `SPRINT_STAGES`, `RISK_LEVELS`, `ALERT_SEVERITIES`

## 0.1.0 (2026-05-07)

Initial public release.
