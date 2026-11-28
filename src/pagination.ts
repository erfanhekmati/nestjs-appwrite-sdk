import { Query } from 'node-appwrite';

/** The item type of an Appwrite list response, such as `Row` for `RowList<Row>`. */
export type ItemOf<Page> = {
  [Key in keyof Page]: Page[Key] extends readonly (infer Item)[] ? Item : never;
}[keyof Page];

/** Fetches one page. Add the given queries to your own: `queries: [...mine, ...paging]`. */
export type PageFetcher<Page> = (paging: string[]) => Promise<Page>;

export interface PaginateOptions {
  /** Items per request. Defaults to 100. */
  pageSize?: number;
}

export interface ListAllOptions extends PaginateOptions {
  /**
   * Most items to load. `listAll()` throws instead of loading more, so a
   * table that grew does not quietly exhaust memory. Defaults to 10 000.
   */
  max?: number;
}

function itemsOf(page: object): { $id: string }[] {
  const arrays = Object.entries(page).filter(([, value]) => Array.isArray(value));
  if (arrays.length !== 1) {
    throw new Error(
      `nestjs-appwrite-sdk: paginate() expects a list response with one array, got ${
        arrays.length ? arrays.map(([key]) => `"${key}"`).join(', ') : 'none'
      }.`,
    );
  }
  return arrays[0]![1] as { $id: string }[];
}

/**
 * Walks every page of any Appwrite list method with cursor pagination, which
 * stays fast on large tables (unlike offsets).
 *
 * Keep the order of your queries stable (for example `Query.orderAsc('$id')`
 * or no order at all), since the cursor is the last item of each page.
 *
 * @example
 * for await (const row of paginate((paging) =>
 *   tables.listRows({ databaseId: 'main', tableId: 'notes', queries: [Query.equal('done', false), ...paging] }),
 * )) {
 *   ...
 * }
 */
export async function* paginate<Page extends { total: number }>(
  fetchPage: PageFetcher<Page>,
  options: PaginateOptions = {},
): AsyncGenerator<ItemOf<Page>, void, undefined> {
  const pageSize = options.pageSize ?? 100;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new Error('nestjs-appwrite-sdk: "pageSize" must be a positive integer.');
  }
  let cursor: string | undefined;
  for (;;) {
    const paging = [Query.limit(pageSize)];
    if (cursor !== undefined) paging.push(Query.cursorAfter(cursor));
    const items = itemsOf(await fetchPage(paging));
    yield* items as ItemOf<Page>[];
    const last = items.at(-1)?.$id;
    // Also stop when a page brings nothing new, so a server that ignores the cursor cannot loop forever.
    if (items.length < pageSize || last === undefined || last === cursor) return;
    cursor = last;
  }
}

/**
 * Loads every page into one array. Use `paginate()` for large results.
 *
 * @throws Error when there are more than `max` items
 */
export async function listAll<Page extends { total: number }>(
  fetchPage: PageFetcher<Page>,
  options: ListAllOptions = {},
): Promise<ItemOf<Page>[]> {
  const max = options.max ?? 10_000;
  const all: ItemOf<Page>[] = [];
  for await (const item of paginate(fetchPage, options)) {
    if (all.length >= max) {
      throw new Error(
        `nestjs-appwrite-sdk: listAll() found more than ${max} items. Raise "max" or iterate with paginate().`,
      );
    }
    all.push(item);
  }
  return all;
}
