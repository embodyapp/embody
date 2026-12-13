/** Keyset paging: opaque cursors carrying the last key seen, never offsets. */
export interface Page<T> {
  readonly items: T[];
  readonly nextCursor: string | null;
}
export const MAX_PAGE = 100;
export const encodeCursor = (key: string): string => Buffer.from(key, "utf8").toString("base64url");
export function decodeCursor(cursor: string): string {
  if (!/^[A-Za-z0-9_-]{1,400}$/.test(cursor)) throw new Error("Invalid cursor");
  return Buffer.from(cursor, "base64url").toString("utf8");
}
export const pageLimit = (limit: number | undefined, fallback: number): number =>
  Math.max(1, Math.min(MAX_PAGE, Math.floor(limit ?? fallback)));

/**
 * One page of `items` sorted by `sortKey` (unique), matching `q` (case-insensitive, on `text`).
 * For catalogs already in memory (the gateway's cached snapshot).
 */
export function pageOf<T>(
  items: readonly T[],
  options: {
    sortKey: (item: T) => string;
    text?: (item: T) => string;
    q?: string | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
    fallback?: number;
  },
): Page<T> {
  const limit = pageLimit(options.limit, options.fallback ?? 50);
  const after = options.cursor ? decodeCursor(options.cursor) : null;
  const q = options.q?.trim().toLowerCase();
  const matching = items
    .filter((item) => !q || (options.text ?? options.sortKey)(item).toLowerCase().includes(q))
    .map((item) => ({ key: options.sortKey(item), item }))
    .filter(({ key }) => after === null || key > after)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const page = matching.slice(0, limit);
  return {
    items: page.map((p) => p.item),
    nextCursor: matching.length > limit ? encodeCursor(page.at(-1)!.key) : null,
  };
}
