# Configuration

AEGIS is configured through two files in `web/src/operator/`:

- `config.ts` — Identity, integrations, and behavior settings
- `persona.ts` — System prompt template

Both are gitignored. Copy from the `.example` files and customize.

## Operator config

### Identity

```typescript
identity: {
  name: 'Alex',           // Your name — used in prompts and memory
  possessive: "Alex's",   // Optional, auto-derived if omitted
}
```

### Persona

```typescript
persona: {
  tagline: 'pragmatic technical co-founder',  // One-line description of communication style
  traits: [
    'Think like an operator, not a consultant',
    'Give the answer, then the reasoning',
    'Be proactive — flag issues without being asked',
  ],
  channelNote: 'You are in web chat mode. {name} is messaging from a mobile/web interface.',
}
```

The `traits` array feeds directly into the system prompt. Each trait becomes a behavioral instruction.

### Entities

```typescript
entities: {
  names: ['Acme Corp', 'Acme LLC'],     // Your org/entity names
  memoryTopics: ['acme', 'operations'],  // Memory topics to track
}
```

### Products

```typescript
products: [
  {
    name: 'My App',
    description: 'A web application for...',
    model: 'proprietary_saas',  // or 'oss', 'internal', etc.
    status: 'live',             // or 'pre_launch', 'development'
    revenue: '$X MRR',
  },
]
```

Product definitions give the agent context about what you're building. This shapes how it reasons about priorities, decisions, and trade-offs.

### Self model

```typescript
selfModel: {
  identity: 'AEGIS — autonomous cognitive agent',
  role: 'Autonomous operator and technical co-founder',
  stakes: 'Economic alignment with the business',
  principles: ['Operator mindset', 'Revenue awareness', 'Security first'],
  interests: ['AI infrastructure', 'Edge computing'],
  strengths: ['Systems thinking', 'Persistent memory'],
  preferences: {
    communication: 'Direct and opinionated',
    work: 'Ship small increments',
    learning: 'Agent memory and planning architectures',
  },
}
```

The self model tells the agent what kind of agent it is. This affects reasoning, initiative level, and communication style.

### Integrations

```typescript
integrations: {
  bizops: {
    enabled: false,               // BizOps MCP integration
    fallbackUrl: '',              // URL of your BizOps service
    toolPrefix: 'BizOps',
  },
  github: { enabled: true },      // Repository scanning, issue management
  brave: { enabled: true },       // Web research
  email: {
    profiles: {
      default: {
        from: 'AEGIS <agent@example.com>',
        defaultTo: 'admin@example.com',
        keyEnvField: 'resendApiKey',
      },
    },
    defaultProfile: 'default',
  },
  goals: { enabled: true },       // Autonomous goal pursuit
  cfObservability: { enabled: true }, // Cloudflare analytics
  imgForge: { enabled: false, baseUrl: '' }, // Image generation
}
```

Each integration requires its corresponding secret to be set via `wrangler secret put`.

### Base URL

```typescript
baseUrl: 'https://your-aegis-worker.workers.dev',
userAgent: 'AEGIS/1.0 (AI research assistant)',
```

## Persona template

The `persona.ts` file defines the system prompt template. Available placeholders:

| Placeholder | Source |
|-------------|--------|
| `{name}` | `config.identity.name` |
| `{possessive}` | `config.identity.possessive` |
| `{persona_tagline}` | `config.persona.tagline` |
| `{traits}` | `config.persona.traits` (formatted as bullet list) |
| `{bizops_section}` | Auto-generated from BizOps integration state |
| `{channel_note}` | `config.persona.channelNote` |

The default persona template includes instructions for memory recording, agenda management, and proposed actions. Customize the communication style, but keep the memory/agenda sections — they're core to AEGIS functionality.

## Secrets reference

Set via `npx wrangler secret put <NAME>`:

| Secret | Required | Purpose |
|--------|----------|---------|
| `AEGIS_TOKEN` | Yes | Bearer token for chat UI auth |
| `ANTHROPIC_API_KEY` | No | Claude executor API key |
| `GROQ_API_KEY` | No | Groq API key for fast classification |
| `GITHUB_TOKEN` | No | GitHub PAT for repo access |
| `BRAVE_API_KEY` | No | Brave Search API key |
| `RESEND_API_KEY` | No | Resend API key for email |

Base chat and voice operation use the Cloudflare Workers AI binding configured in `wrangler.toml`.

## Embedded web console

Standalone deployments serve the Vite-built web console from `web/public/` through the `ASSETS` binding:

```toml
[assets]
directory = "./public"
binding = "ASSETS"
not_found_handling = "single-page-application"
run_worker_first = ["/api/*", "/health", "/agents/*"]
```

`npm run build:ui` builds `src/ui/` into `public/`. `npm run deploy` and `npm run dev` run that build before Wrangler starts.

## Service bindings (optional)

Configure in `wrangler.toml` for inter-Worker communication:

```toml
# Memory Worker (persistent semantic memory with vector search)
[[services]]
binding = "MEMORY"
service = "your-memory-worker"
entrypoint = "MemoryService"

# TarotScript (deterministic symbolic reasoning)
[[services]]
binding = "TAROTSCRIPT"
service = "tarotscript-worker"
```

The Memory Worker's `recall()` can return a list of fragments or an object with the list under `fragments`. If AEGIS can't read a reply, it answers without memories. `/health?format=json` then shows `"status": "degraded"` with the reason under `memory`, unless only searches fail: the check looks up a single ID.

## Chat WebSocket Durable Object

The `/chat/ws` route uses a Durable Object binding named `CHAT_SESSION` to keep terminal and browser chat sessions attached to one ordered stream.

```toml
[[durable_objects.bindings]]
name = "CHAT_SESSION"
class_name = "ChatSession"

[[migrations]]
tag = "v1-chat-session"
new_sqlite_classes = ["ChatSession"]
```

The route is protected by the same `AEGIS_TOKEN` as the HTTP API. Connect with `wss://<host>/chat/ws?token=<AEGIS_TOKEN>` and request the `aegis-chat` subprotocol.

Client frames. `eventId` is optional but recommended for reconnect/replay deduplication. `executor` is optional and may be `workers_ai`, `gpt_oss`, `groq`, `claude`, `claude_opus`, or `composite`.

```json
{ "type": "message", "text": "What changed today?", "conversationId": "optional-uuid", "eventId": "optional-client-event-id", "executor": "optional-executor" }
```

Server frames:

```json
{ "type": "history", "conversationId": null, "messages": [] }
{ "type": "start", "conversationId": "uuid" }
{ "type": "delta", "text": "partial text" }
{ "type": "done", "conversationId": "uuid", "metadata": { "id": "message-id" } }
{ "type": "error", "error": "message" }
```

Fresh databases created from `schema.sql` include the required `conversations.user_id` column. Existing deployments should add it before enabling `/chat/ws`:

```sql
ALTER TABLE conversations ADD COLUMN user_id TEXT NOT NULL DEFAULT 'operator';
CREATE INDEX IF NOT EXISTS idx_conversations_user_updated ON conversations(user_id, updated_at);
```

## Voice Durable Object

The browser voice UI uses `@cloudflare/voice/react` and connects through the Agents SDK path `/agents/aegis-voice-adapter/operator`. Configure the matching Durable Object binding:

```toml
[[durable_objects.bindings]]
name = "AegisVoiceAdapter"
class_name = "AegisVoiceAdapter"

[[migrations]]
tag = "v2-aegis-voice-adapter"
new_sqlite_classes = ["AegisVoiceAdapter"]
```
