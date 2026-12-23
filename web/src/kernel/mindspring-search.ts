// Search MindSpring for past conversations, for the recall pipeline and the curiosity cycle.

const WORKSPACE_SEARCH = 'https://mindspring/api/v2/workspaces/aegis-daemon/search';

/**
 * The notebook where Claude and Codex sessions are archived. The workspace search
 * covers every notebook, also the wiki copy and the facts that core exports, and
 * callers present what they get as past conversations, so only hits from this one count.
 *
 * Don't switch to the notebook's own search to save the filtering: MindSpring first
 * joins all its sources with all its chunks to count them, which takes seconds once
 * there are hundreds of sessions.
 */
export const SESSION_NOTEBOOK_TITLE = 'session_history';

/**
 * The most MindSpring returns. Other notebooks are dropped after the search, so ask
 * for as many as possible. They can still take all the places.
 */
const SEARCH_LIMIT = 50;

export interface MindSpringResult {
  id: string;
  title: string;
  text: string;
  score: number;
  notebook_id?: string | null;
  notebook_title?: string | null;
}

/** At most `limit` hits, best first. Throws when MindSpring can't be reached or answers with an error. */
export async function searchPastConversations(
  env: { mindspringFetcher: Fetcher; mindspringToken: string },
  query: string,
  { limit, threshold, signal }: { limit: number; threshold: number; signal?: AbortSignal },
): Promise<MindSpringResult[]> {
  const res = await env.mindspringFetcher.fetch(WORKSPACE_SEARCH, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${env.mindspringToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, limit: SEARCH_LIMIT, threshold }),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { results = [], note } = await res.json<{ results?: MindSpringResult[]; note?: string }>();
  // MindSpring's own reason why nothing can be found yet, such as a missing upgrade step.
  if (note) console.warn('[mindspring-search]', note);
  const sessions = results.filter((hit) => hit.notebook_title === SESSION_NOTEBOOK_TITLE);
  if (results.length >= SEARCH_LIMIT && sessions.length < limit) {
    console.warn(`[mindspring-search] Other notebooks took ${results.length - sessions.length} of ${results.length} places, sessions may be missing`);
  }
  return sessions.slice(0, limit);
}
