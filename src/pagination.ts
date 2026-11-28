import { Query } from 'node-appwrite';

/** Element type of a list response, e.g. `Row` for `RowList<Row>`. */
export type ItemOf<Page> = {
  [Key in keyof Page]: Page[Key] extends readonly (infer Item)[] ? Item : never;
}[keyof Page];

/** Fetches one page; append `paging` to your own queries. */
export type PageFetcher<Page> = (paging: string[]) => Promise<Page>;

export interface PaginateOptions {
  /** Defaults to 100. */
  pageSize?: number;
}

export interface ListAllOptions extends PaginateOptions {
  /** Throws beyond this many items rather than growing without bound. Defaults to 10 000. */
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
 * Iterates every page of a list method using cursors, which unlike offsets stay
 * fast on large tables. The query order must be stable across pages.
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
    // Guards against a server that ignores the cursor.
    if (items.length < pageSize || last === undefined || last === cursor) return;
    cursor = last;
  }
}

/** @throws Error when there are more than `max` items */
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
