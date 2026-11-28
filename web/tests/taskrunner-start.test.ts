// #75 / #109 review: the first terminal result of a task is final, and /next
// claims nothing, so the local task runner must own a task (/start succeeded)
// before it reports any result for it. Otherwise a second runner's "Repo not
// found" / "Auth preflight failed" / "Repo locked" could become the result.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const script = readFileSync(fileURLToPath(new URL('../../scripts/taskrunner.sh', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

function executeTaskBody(): string {
  const start = script.indexOf('\nexecute_task() {');
  expect(start).toBeGreaterThan(-1);
  const end = script.indexOf('\n}\n', start);
  return script.slice(start, end);
}

describe('taskrunner.sh: /start before any result', () => {
  it('every mark_completed in execute_task comes after mark_started', () => {
    const body = executeTaskBody();
    const started = body.indexOf('mark_started "$task_id"');
    expect(started).toBeGreaterThan(-1);
    const completes = [...body.matchAll(/mark_completed "\$task_id"/g)].map((m) => m.index!);
    expect(completes.length).toBeGreaterThan(3);
    for (const at of completes) expect(at).toBeGreaterThan(started);
  });

  it('runs on 2xx, continues only without an HTTP answer, and skips on anything else', () => {
    const body = executeTaskBody();
    const block = body.slice(body.indexOf('case "$start_code" in'), body.indexOf('esac', body.indexOf('case "$start_code" in')));
    expect(block).toMatch(/2\?\?\) ;;/);
    expect(block).toMatch(/000\|""\)\s*\n\s*log "│  \/start got no HTTP answer; continuing"/);
    expect(block).toMatch(/\*\)\s*\n[\s\S]*finish_task_attempt\s*\n\s*return 0/);
  });

  it('mark_started reports the HTTP status of /start', () => {
    const fn = script.slice(script.indexOf('\nmark_started() {'), script.indexOf('\n}\n', script.indexOf('\nmark_started() {')));
    expect(fn).toContain(`-o /dev/null -w '%{http_code}'`);
  });
});
