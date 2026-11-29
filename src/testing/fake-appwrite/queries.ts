import { FakeError } from './protocol.js';

export interface ParsedQuery {
  method: string;
  attribute?: string;
  values?: unknown[];
}

export function parseQueries(url: URL): ParsedQuery[] {
  return [...url.searchParams]
    .filter(([key]) => /^queries\[\d+\]$/.test(key))
    .map(([, value]) => JSON.parse(value) as ParsedQuery);
}

const PAGING = new Set([
  'limit',
  'offset',
  'cursorAfter',
  'cursorBefore',
  'orderAsc',
  'orderDesc',
  'select',
]);
const isPaging = (query: ParsedQuery) => PAGING.has(query.method);
const FILTERS = new Set([
  'equal',
  'notEqual',
  'lessThan',
  'lessThanEqual',
  'greaterThan',
  'greaterThanEqual',
  'between',
  'isNull',
  'isNotNull',
  'startsWith',
  'endsWith',
  'contains',
]);

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  return (a as number | string) < (b as number | string) ? -1 : 1;
}

function matches(item: Record<string, unknown>, query: ParsedQuery): boolean {
  const value = item[query.attribute ?? ''];
  const values = query.values ?? [];
  switch (query.method) {
    case 'equal':
      return values.some((v) => (Array.isArray(value) ? value.includes(v) : value === v));
    case 'notEqual':
      return values.every((v) => value !== v);
    case 'lessThan':
      return compare(value, values[0]) < 0;
    case 'lessThanEqual':
      return compare(value, values[0]) <= 0;
    case 'greaterThan':
      return compare(value, values[0]) > 0;
    case 'greaterThanEqual':
      return compare(value, values[0]) >= 0;
    case 'between':
      return compare(value, values[0]) >= 0 && compare(value, values[1]) <= 0;
    case 'isNull':
      return value === null || value === undefined;
    case 'isNotNull':
      return value !== null && value !== undefined;
    case 'startsWith':
      return typeof value === 'string' && value.startsWith(String(values[0]));
    case 'endsWith':
      return typeof value === 'string' && value.endsWith(String(values[0]));
    case 'contains':
      return values.some((v) =>
        Array.isArray(value)
          ? value.includes(v)
          : typeof value === 'string' && value.includes(String(v)),
      );
    default:
      throw invalid(`FakeAppwrite does not support the "${query.method}" query.`);
  }
}

function invalid(message: string): FakeError {
  return new FakeError(400, 'general_query_invalid', message);
}

/** One page of the items, and how many match on all pages together. */
export function queryPage<T extends { $id: string }>(
  items: T[],
  queries: ParsedQuery[],
): { total: number; items: T[] } {
  for (const query of queries) {
    if (!isPaging(query) && !FILTERS.has(query.method)) {
      throw invalid(`FakeAppwrite does not support the "${query.method}" query.`);
    }
  }
  const ordered = sorted(items, queries);
  const filter = (list: T[]) =>
    list.filter((item) =>
      queries.every((q) => isPaging(q) || matches(item as Record<string, unknown>, q)),
    );

  // The first cursor counts. Its row needn't match the filters itself.
  const cursor = queries.find((q) => q.method === 'cursorAfter' || q.method === 'cursorBefore');
  const before = cursor?.method === 'cursorBefore';
  let candidates = ordered;
  if (cursor) {
    const index = ordered.findIndex((item) => item.$id === cursor.values?.[0]);
    if (index === -1) throw new FakeError(400, 'general_cursor_not_found', 'Cursor not found.');
    candidates = before ? ordered.slice(0, index) : ordered.slice(index + 1);
  }

  const numberOf = (method: string, fallback: number) =>
    Number(queries.find((q) => q.method === method)?.values?.[0] ?? fallback);
  const offset = numberOf('offset', 0);
  const limit = numberOf('limit', 25);
  if (!(limit >= 1)) throw invalid('Invalid query: Invalid limit.');
  const found = filter(candidates);
  // Before a cursor, the page is counted back from it, and keeps the list's order.
  const end = found.length - offset;
  const page = before
    ? found.slice(Math.max(0, end - limit), Math.max(0, end))
    : found.slice(offset, offset + limit);
  return { total: filter(ordered).length, items: page };
}

export function applyQueries<T extends { $id: string }>(items: T[], queries: ParsedQuery[]): T[] {
  return queryPage(items, queries).items;
}

function sorted<T extends object>(items: T[], queries: ParsedQuery[]): T[] {
  const orders = queries.filter((q) => q.method === 'orderAsc' || q.method === 'orderDesc');
  return [...items].sort((a, b) => {
    for (const order of orders) {
      const key = order.attribute ?? '';
      const diff = compare(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
      );
      if (diff) return order.method === 'orderAsc' ? diff : -diff;
    }
    return 0;
  });
}

/**
 * Applies `select`. Like Appwrite, it always keeps the `$` fields. The fake has no
 * schema, so a column that doesn't exist is left out instead of refused.
 */
export function selectColumns<T extends object>(row: T, queries: ParsedQuery[]): T {
  const selects = queries.filter((q) => q.method === 'select');
  if (!selects.length) return row;
  if (selects.some((q) => !q.values?.length)) {
    throw invalid('Invalid query: No columns selected.');
  }
  // `author.name` keeps the whole of `author`.
  const columns = new Set(selects.flatMap((q) => q.values!.map((v) => String(v).split('.')[0]!)));
  if (columns.has('*')) return row;
  return Object.fromEntries(
    Object.entries(row).filter(([key]) => key.startsWith('$') || columns.has(key)),
  ) as T;
}

/** A single row takes `select` only. */
export function assertSelectOnly(queries: ParsedQuery[]): void {
  const other = queries.find((q) => q.method !== 'select');
  if (other) throw invalid(`Invalid query method: ${other.method}`);
}
