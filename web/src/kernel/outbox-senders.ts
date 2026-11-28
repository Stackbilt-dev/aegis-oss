// Channel senders for the outbox (kernel/outbox.ts).
//
// An agent chooses each message's recipient, so a sender must never deliver
// to wherever that string points. Each one limits recipients to what the
// operator configured: an email allowlist, named webhook endpoints, or the
// principal's own conversations.

import { OutboxPermanentError, type OutboxSender } from './outbox.js';

/** Other 4xx and unfollowed redirects won't change on a retry. */
function assertDelivered(res: Response, what: string): void {
  // Only the status is used, and an unread body would hold the connection
  // open. Not awaited: a slow cancel must not turn a delivery into a timeout.
  res.body?.cancel().catch(() => undefined);
  if (res.ok) return;
  const message = `${what} returned HTTP ${res.status}`;
  const retryable = res.status >= 500 || res.status === 408 || res.status === 409 || res.status === 425 || res.status === 429;
  throw retryable ? new Error(message) : new OutboxPermanentError(message);
}

/**
 * Plain-text email through Resend. `allowedRecipients` is required, and
 * matching ignores case. The idempotency key stops a retry from delivering
 * twice for as long as Resend remembers it (24 h when this was written).
 */
export function createEmailSender(config: { apiKey: string; from: string; allowedRecipients: string[] }): OutboxSender {
  if (!config.apiKey || !config.from) throw new Error('outbox email: apiKey and from are required');
  const allowed = new Set(config.allowedRecipients.map((r) => r.trim().toLowerCase()));
  return async (message, { idempotencyKey, signal }) => {
    const to = message.recipient.toLowerCase();
    if (!allowed.has(to)) throw new OutboxPermanentError('email recipient is not in allowedRecipients');
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({ from: config.from, to: [to], subject: message.subject ?? 'Update', text: message.body }),
      signal,
    });
    assertDelivered(res, 'email provider');
  };
}

/**
 * POST JSON to an operator-configured endpoint. `recipient` is a name in
 * `endpoints`, never a URL. Redirects aren't followed.
 */
export function createWebhookSender(config: {
  endpoints: Record<string, { url: string; headers?: Record<string, string> }>;
}): OutboxSender {
  const endpoints = new Map(Object.entries(config.endpoints));
  for (const [name, { url }] of endpoints) {
    if (new URL(url).protocol !== 'https:') throw new Error(`outbox webhook: endpoint ${name} must use https`);
  }
  return async (message, { idempotencyKey, signal }) => {
    const endpoint = endpoints.get(message.recipient);
    if (!endpoint) throw new OutboxPermanentError('webhook recipient is not a configured endpoint');
    // Headers ignores case, so these replace a configured "content-type" instead of joining it.
    const headers = new Headers(endpoint.headers);
    headers.set('Content-Type', 'application/json');
    headers.set('Idempotency-Key', idempotencyKey);
    const res = await fetch(endpoint.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: message.id, principal: message.principal, subject: message.subject, body: message.body, priority: message.priority,
      }),
      redirect: 'manual',
      signal,
    });
    assertDelivered(res, 'webhook');
  };
}

/**
 * Add an assistant message to a stored conversation. `recipient` is the
 * conversation id, and the conversation's user_id must be the message's
 * principal (or what `userId` maps it to). The row's id is the idempotency
 * key, so a retry can't add it twice. Connected clients see it when they next
 * load the conversation; this doesn't push to them.
 */
export function createChatSender(db: D1Database, opts: { userId?: (principal: string) => string } = {}): OutboxSender {
  return async (message, { idempotencyKey }) => {
    const userId = opts.userId ? opts.userId(message.principal) : message.principal;
    const content = message.subject ? `${message.subject}\n\n${message.body}` : message.body;
    await db.batch([
      db.prepare(
        `INSERT INTO messages (id, conversation_id, role, content)
         SELECT ?, id, 'assistant', ? FROM conversations WHERE id = ? AND user_id = ?
         ON CONFLICT (id) DO NOTHING`,
      ).bind(idempotencyKey, content, message.recipient, userId),
      db.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ? AND user_id = ?")
        .bind(message.recipient, userId),
    ]);
    // There either way, whether this attempt or an earlier one added it.
    const stored = await db.prepare('SELECT id FROM messages WHERE id = ? AND conversation_id = ?')
      .bind(idempotencyKey, message.recipient).first();
    if (!stored) throw new OutboxPermanentError('chat recipient is not one of this principal\'s conversations');
  };
}
