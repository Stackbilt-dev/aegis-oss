// #107: the scheduler's task audit chain had no table, so every write was
// silently skipped; and getChainHead ordered by a one-second created_at, so a
// burst of records could hand the next cycle a stale head and fork the chain.
// Runs the real schema.sql and migration on node:sqlite.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSqliteD1 } from './helpers/sqlite-d1.js';
import { getChainHead, writeTaskAuditRecord } from '../src/kernel/scheduled/task-audit.js';
import { computeHash } from '../src/lib/audit-chain/chain.js';
import { GENESIS_HASH } from '../src/lib/audit-chain/types.js';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const SCHEMA = read('../schema.sql');
const MIGRATION = read('../migrations/0005_task_audit_chain.sql');

type Row = { record_id: string; namespace: string; event_type: string; hash: string; prev_hash: string; actor: string; timestamp: string; payload: string };
const rows = (db: ReturnType<typeof createSqliteD1>) =>
  db.raw.prepare('SELECT * FROM task_audit_chain ORDER BY rowid').all() as Row[];

async function writeBurst(db: D1Database, n: number): Promise<string> {
  let head = await getChainHead(db);
  for (let i = 0; i < n; i++) {
    head = await writeTaskAuditRecord(db, { taskName: `t${i}`, status: i % 3 ? 'ok' : 'error', durationMs: i, errorMessage: i % 3 ? undefined : 'boom', chainHead: head });
  }
  return head;
}

describe('task_audit_chain table', () => {
  it('exists in schema.sql, so writes succeed on a fresh install', async () => {
    const db = createSqliteD1(SCHEMA);
    expect(await getChainHead(db)).toBe(GENESIS_HASH);
    await writeBurst(db, 3);
    expect(rows(db)).toHaveLength(3);
  });

  it('the migration creates the same table on a database without it, and is re-runnable', async () => {
    const db = createSqliteD1('CREATE TABLE unrelated (id INTEGER);');
    await expect(getChainHead(db)).rejects.toThrow(/no such table/);
    db.raw.exec(MIGRATION);
    db.raw.exec(MIGRATION);
    await writeBurst(db, 2);
    expect(rows(db)).toHaveLength(2);
    const cols = (sql: string) => {
      const d = createSqliteD1(sql);
      return d.raw.prepare("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('task_audit_chain')").all();
    };
    expect(cols(MIGRATION)).toEqual(cols(SCHEMA));
  });
});

describe('chain linkage', () => {
  it('a burst of records in the same second stays one unbroken chain', async () => {
    const db = createSqliteD1(SCHEMA);
    const head1 = await writeBurst(db, 30);
    // Every record shares the created_at second; the head is still the last one.
    const seconds = db.raw.prepare('SELECT COUNT(DISTINCT created_at) AS n FROM task_audit_chain').get() as { n: number };
    expect(seconds.n).toBeLessThanOrEqual(2);
    expect(await getChainHead(db)).toBe(head1);

    // A second "cycle" reads the head and continues the chain from it.
    const head2 = await writeBurst(db, 30);
    expect(await getChainHead(db)).toBe(head2);

    const all = rows(db);
    expect(all[0].prev_hash).toBe(GENESIS_HASH);
    for (let i = 1; i < all.length; i++) expect(all[i].prev_hash).toBe(all[i - 1].hash);
  });

  it('each stored hash recomputes from its record and prev_hash', async () => {
    const db = createSqliteD1(SCHEMA);
    await writeBurst(db, 4);
    for (const r of rows(db)) {
      const record = {
        record_id: r.record_id, namespace: r.namespace, event_type: r.event_type,
        prev_hash: r.prev_hash, actor: r.actor, timestamp: r.timestamp, payload: JSON.parse(r.payload),
      };
      expect(await computeHash(r.prev_hash, new TextEncoder().encode(JSON.stringify(record)))).toBe(r.hash);
    }
  });

  it('ties on created_at resolve to the latest insert, not an arbitrary row', async () => {
    // Without our index (a table another deployment created), SQLite sorts the
    // ties itself and the order is unspecified unless the query breaks them.
    const db = createSqliteD1(SCHEMA);
    db.raw.exec('DROP INDEX idx_task_audit_chain_ns');
    const ins = db.raw.prepare("INSERT INTO task_audit_chain (record_id, namespace, event_type, hash, prev_hash, actor, timestamp, payload, created_at) VALUES (?, 'task-runner', 'task.ok', ?, 'x', 'a', 't', '{}', '2026-01-01 00:00:00')");
    // Insert in an order whose primary keys sort opposite to insertion order.
    for (const [id, hash] of [['z', 'h1'], ['m', 'h2'], ['a', 'h3']]) ins.run(id, hash);
    expect(await getChainHead(db)).toBe('h3');
  });
});
