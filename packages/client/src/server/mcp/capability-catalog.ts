import type { Client } from '@modelcontextprotocol/client';

export type PaginatedListMethod =
  | 'tools/list'
  | 'prompts/list'
  | 'resources/list'
  | 'resources/templates/list';

/**
 * Fetches all pages of a paginated MCP list method directly via `client.request()`.
 * Used on resumed legacy Streamable HTTP sessions where SDK v2.5 skipped `initialize()`
 * so `_serverCapabilities` is undefined and `client.list*()` would short-circuit to `[]`.
 */
export async function probePaginatedList<TItem, TResult extends { nextCursor?: string }>(
  client: Client,
  method: PaginatedListMethod,
  extract: (page: TResult) => TItem[],
  errorHandler: (error: unknown) => TResult,
  maxPages = 64,
): Promise<TItem[]> {
  const seenCursors = new Set<string>();
  const items: TItem[] = [];
  let cursor: string | undefined;
  let pages = 0;

  do {
    pages += 1;
    if (maxPages > 0 && pages > maxPages) break;
    const params = cursor !== undefined ? { cursor } : {};
    const page = await (
      client.request({ method, params } as any) as Promise<TResult>
    ).catch(errorHandler);
    items.push(...extract(page));
    if (!page.nextCursor || seenCursors.has(page.nextCursor)) break;
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  } while (cursor);

  return items;
}
