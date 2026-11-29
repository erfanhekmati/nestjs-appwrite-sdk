import { BadRequestException, type ExecutionContext, createParamDecorator } from '@nestjs/common';
import { Query } from 'node-appwrite';
import { isAppwriteId } from './permissions.js';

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

export interface PageQueryOptions {
  /** Rows when the client names no `limit`. Defaults to 25, or `max` if lower. */
  defaultLimit?: number;
  /** A higher `limit` is lowered to this. Defaults to 100. */
  max?: number;
}

/**
 * Appwrite queries for one page, from `?limit=20&cursor=<last row ID>`. Only
 * those two are read, so a client can't add queries of its own. HTTP only.
 *
 * @example
 * list(@PageQuery({ max: 50 }) page: string[]) {
 *   return this.notes.list([Query.orderDesc('$createdAt'), ...page]);
 * }
 */
export function PageQuery(options: PageQueryOptions = {}): ParameterDecorator {
  const max = options.max ?? 100;
  const defaultLimit = options.defaultLimit ?? Math.min(25, max);
  if (![max, defaultLimit].every((n) => Number.isInteger(n) && n >= 1) || defaultLimit > max) {
    throw new Error(
      'nestjs-appwrite-sdk: @PageQuery() needs positive integers, with "defaultLimit" no higher than "max".',
    );
  }
  return PageQueryDecorator({ defaultLimit, max });
}

const PageQueryDecorator = createParamDecorator(
  ({ defaultLimit, max }: Required<PageQueryOptions>, ctx: ExecutionContext): string[] => {
    if (ctx.getType() !== 'http') {
      throw new Error('nestjs-appwrite-sdk: @PageQuery() reads HTTP query strings only.');
    }
    const { limit, cursor } =
      ctx.switchToHttp().getRequest<{ query?: Record<string, unknown> }>().query ?? {};
    // A repeated parameter arrives as an array, which both checks refuse.
    if (limit !== undefined && !(typeof limit === 'string' && /^[1-9]\d*$/.test(limit))) {
      throw new BadRequestException('"limit" must be a positive integer');
    }
    if (cursor !== undefined && !isAppwriteId(cursor)) {
      throw new BadRequestException('"cursor" must be a row ID');
    }
    const queries = [
      Query.limit(limit === undefined ? defaultLimit : Math.min(Number(limit), max)),
    ];
    if (cursor !== undefined) queries.push(Query.cursorAfter(cursor));
    return queries;
  },
);
