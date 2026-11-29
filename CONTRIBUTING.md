# Contributing to AEGIS

Thanks for your interest in contributing to AEGIS.

## Getting Started

```bash
cd web
npm install
npm test        # Run the test suite
npm run typecheck  # TypeScript checks
```

## Development

- **Language**: TypeScript, strict mode, ES modules
- **Style**: 2-space indent, single quotes, semicolons
- **Naming**: PascalCase for types/interfaces, camelCase for functions/variables
- **Commits**: [Conventional Commits](https://www.conventionalcommits.org/) — `feat:`, `fix:`, `docs:`, `chore:`, `test:`, `refactor:`

## Project Structure

```
web/
  src/                 # TypeScript source
    core.ts            # Extension interfaces + createAegisApp() factory
    exports.ts         # Barrel export (@stackbilt/aegis-core entry point)
    kernel/            # Cognitive kernel (dispatch, routing, memory, scheduled tasks)
    operator/          # Operator config, persona, prompt builder
    routes/            # Hono API routes
    mcp/               # MCP server implementation
    lib/               # Shared libraries (observability, audit-chain)
  tests/               # Vitest test suite
  schema.sql           # D1 database schema
scripts/               # Deploy, taskrunner, hooks, local CI
.ai/                   # ADF governance context
docs/                  # User-facing documentation
```

## Using as a Dependency

AEGIS can be consumed as `@stackbilt/aegis-core` — a package that provides the kernel, memory system, dispatch loop, and base routes. Your deployment extends it with custom routes, scheduled tasks, and integrations.

### Install

```bash
# npm (when published)
npm install @stackbilt/aegis-core

# git dependency
npm install git+https://github.com/Stackbilt-dev/aegis-oss.git#main

# local (for co-development)
npm install file:../aegis-oss/web
```

### Extend with createAegisApp()

```ts
import { createAegisApp } from '@stackbilt/aegis-core';
import type { ScheduledTaskPlugin, RoutePlugin } from '@stackbilt/aegis-core';
import { Hono } from 'hono';

// Your operator config
import { operatorConfig } from './operator/config.js';
import { buildEdgeEnv } from './edge-env.js';

// Your custom routes
const myRoutes = new Hono();
myRoutes.get('/api/custom', (c) => c.json({ hello: 'world' }));

// Your custom scheduled task
const myTask: ScheduledTaskPlugin = {
  name: 'my-heartbeat',
  phase: 'heartbeat',
  run: async (env) => {
    console.log('Custom task running');
  },
};

// Compose
const aegis = createAegisApp({
  operator: operatorConfig,
  routes: [{ prefix: '/', router: myRoutes }],
  scheduledTasks: [myTask],
});

export default {
  fetch: aegis.app.fetch,
  scheduled: (_event, env, ctx) => {
    ctx.waitUntil(aegis.runScheduled(buildEdgeEnv(env)));
  },
};
```

### What createAegisApp() Provides

Core routes mounted automatically:
- `GET /health` — system health dashboard
- `GET/POST /api/sessions` — session management
- `GET/POST /api/messages` — message handling + dispatch
- `GET/POST /api/conversations` — conversation threads
- `POST /api/feedback` — user feedback
- `GET /api/observability` — system metrics
- `GET/POST /api/cc-tasks` — Claude Code task queue
- `GET /api/pages/:id` — static pages
- `GET/POST /api/dynamic-tools` — runtime tool management
- `GET /api/scheduled-tasks`, `POST /api/scheduled-tasks/:name/run` — list scheduled tasks, or run one now (operator token required; mounted when you pass `buildEnv`, the env builder your `scheduled` handler uses; skips the cycle's hour gates, not a task's own gates). Also `aegis.runScheduledTask(env, name)`.

Core scheduled tasks (heartbeat + cron phases):
- Memory consolidation, pruning, and reflection
- Agenda escalation
- CI/CD monitoring
- Feed watching
- Cost reporting
- And more — see `kernel/scheduled/index.ts`

### Extension Points

| Interface | Purpose | Example |
|-----------|---------|---------|
| `ScheduledTaskPlugin` | Custom scheduled tasks | ARGUS analytics, social engagement |
| `ExecutorPlugin` | Custom LLM executors | Cerebras, custom fine-tuned models |
| `RoutePlugin` | Additional API routes | Telegram webhooks, video briefs |
| `McpToolPlugin` | Additional MCP tools | Domain-specific tools |

### Subpath Imports

For granular imports, use subpath exports:

```ts
// Barrel (most common)
import { dispatch, recordMemory, KernelIntent } from '@stackbilt/aegis-core';

// Specific subsystems
import { route } from '@stackbilt/aegis-core/kernel/router';
import { recordEpisode } from '@stackbilt/aegis-core/kernel/memory';
import { executeClaude } from '@stackbilt/aegis-core/kernel/executors';
import { operatorConfig } from '@stackbilt/aegis-core/operator';
import { bearerAuth } from '@stackbilt/aegis-core/auth';
import { buildEdgeEnv } from '@stackbilt/aegis-core/edge-env';
import { VERSION } from '@stackbilt/aegis-core/version';
```

### Env and EdgeEnv

The core package exports `Env` (Cloudflare Worker bindings) and `EdgeEnv` (runtime environment). Your deployment likely has additional bindings:

```ts
import type { Env as CoreEnv } from '@stackbilt/aegis-core';

// Extend with your service bindings
interface Env extends CoreEnv {
  MY_SERVICE: Fetcher;
  MY_SECRET: string;
}
```

## What NOT to commit

- `web/wrangler.toml` — contains account-specific IDs (use `wrangler.toml.example`)
- `web/src/operator/config.ts` / `persona.ts` — user customizations (use `.example` files)
- `.dev.vars`, `.env` — secrets
- Account IDs, API tokens, or internal URLs

## Contract tests (OTDD)

Domain contracts live in `web/src/contracts/*.contract.ts`. Each contract is the authoritative source of truth for its bounded context — schema, operations, state machine, invariants, and authority rules.

When adding or modifying a contract, also update (or create) the corresponding `web/tests/*-contract.test.ts` file to cover:

- **Schema constraints** — one passing and one failing fixture per field constraint
- **Operation inputs** — valid and invalid inputs per operation
- **State machine** — every valid transition, every invalid attempt on terminal states, multi-source transitions
- **Invariants** — both the happy path and the violation path for each named invariant
- **Authority** — assert which roles are permitted and excluded per operation

Derive all fixtures directly from the contract — no mocks, no D1. Import the contract object and call `.schema.parse()`, `.operations.*.input.parse()`, `.states.transitions`, and `.invariants[].check()` directly.

## Running the CI checks locally

`scripts/local-ci.sh` runs the same commands as the CI and governance workflows on a clean copy of a commit. It's for when GitHub Actions isn't running. It needs Linux (or WSL on Windows) and Node 22:

```bash
git fetch origin
scripts/local-ci.sh                  # HEAD, with governance checks against origin/main
scripts/local-ci.sh <head> <base>    # any local commits or refs
scripts/local-ci.sh <head> -         # CI only, as on a push to main
```

- It passed only if the last line is `PASS <sha>`. `PASS (CI only) <sha>` means the governance checks were skipped. If that commit changes, run it again.
- When you report a result, say that it's a local run, not an Actions check, and include any `WARNING` or `NOTE` lines. Whether it can stand in for Actions is up to the maintainer.
- If you change a workflow's steps or Node version, update the script too.

Run `scripts/local-ci.sh --help` for details, including how to use it with Windows worktrees.

On Windows, `.sh` files you checked out before `.gitattributes` was added can keep CRLF line endings. If Bash can't run one and you haven't changed it, delete it and restore it with `git checkout -- <file>`.

## Pull Requests

1. Fork the repo and create a feature branch from `main`
2. Write tests for new functionality
3. Ensure `npm test` and `npm run typecheck` pass
4. Use a descriptive PR title following conventional commit format
5. Keep PRs focused — one feature or fix per PR

## Reporting Issues

Open an issue on GitHub with:
- What you expected to happen
- What actually happened
- Steps to reproduce
- Environment details (OS, Node version, Wrangler version)

## License

By contributing, you agree that your contributions will be licensed under the Apache 2.0 License.
