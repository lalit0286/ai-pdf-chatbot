/** Position after which the next page starts. Opaque to clients: the API encodes it. */
export interface PageCursor {
  /** The sort timestamp of the last item on the previous page. */
  at: Date;
  id: string;
}

export interface PageOptions {
  /** 1 to 100. Default 20. */
  limit?: number;
  cursor?: PageCursor;
}

export interface Page<T> {
  items: T[];
  /** Present when there may be more items. */
  nextCursor: PageCursor | null;
}

export const MAX_PAGE_SIZE = 100;

export function pageSize(limit: number | undefined): number {
  const size = limit ?? 20;
  if (!Number.isInteger(size) || size < 1 || size > MAX_PAGE_SIZE) {
    throw new RangeError(`limit must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  }
  return size;
}

/**
 * Turns `size + 1` fetched rows into a page. Fetching one extra row tells us
 * whether another page exists without a COUNT query.
 */
export function toPage<T extends { id: string }>(
  rows: T[],
  size: number,
  sortKey: (row: T) => Date,
): Page<T> {
  const items = rows.slice(0, size);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > size && last ? { at: sortKey(last), id: last.id } : null,
  };
}
