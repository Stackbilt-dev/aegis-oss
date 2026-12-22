// Search MindSpring for past conversations, for the recall pipeline and the curiosity cycle.

const WORKSPACE_SEARCH = 'https://mindspring/api/v2/workspaces/aegis-daemon/search';

/**
 * The notebook that holds a copy of the wiki. The workspace search covers every
 * notebook, and callers present what it finds as past conversations, so pages
 * from this one are left out.
 */
export const WIKI_NOTEBOOK_TITLE = 'AEGIS Wiki';

/**
 * The most MindSpring returns. Wiki pages are dropped after the search, so ask
 * for enough that they don't take all the places.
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

/** At most `limit` hits, best first. Empty when MindSpring answers with an error; throws when it can't be reached. */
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
  if (!res.ok) return [];
  const data = await res.json<{ results?: MindSpringResult[] }>();
  return (data.results ?? []).filter((hit) => hit.notebook_title !== WIKI_NOTEBOOK_TITLE).slice(0, limit);
}
