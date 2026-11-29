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
export const isPaging = (query: ParsedQuery) => PAGING.has(query.method);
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
      throw new FakeError(
        400,
        'general_query_invalid',
        `FakeAppwrite does not support the "${query.method}" query.`,
      );
  }
}

export function applyQueries<T extends { $id: string }>(
  items: T[],
  queries: ParsedQuery[],
  defaultLimit = 25,
): T[] {
  for (const query of queries) {
    if (!isPaging(query) && !FILTERS.has(query.method)) {
      throw new FakeError(
        400,
        'general_query_invalid',
        `FakeAppwrite does not support the "${query.method}" query.`,
      );
    }
  }
  let result = items.filter((item) =>
    queries.every((q) => isPaging(q) || matches(item as Record<string, unknown>, q)),
  );
  const orders = queries.filter((q) => q.method === 'orderAsc' || q.method === 'orderDesc');
  if (orders.length) {
    result = [...result].sort((a, b) => {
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
  for (const query of queries) {
    const cursor = query.values?.[0];
    if (query.method === 'cursorAfter') {
      const index = result.findIndex((item) => item.$id === cursor);
      if (index === -1) throw new FakeError(400, 'general_cursor_not_found', 'Cursor not found.');
      result = result.slice(index + 1);
    }
    if (query.method === 'cursorBefore') {
      const index = result.findIndex((item) => item.$id === cursor);
      if (index === -1) throw new FakeError(400, 'general_cursor_not_found', 'Cursor not found.');
      result = result.slice(0, index);
    }
  }
  const offset = queries.find((q) => q.method === 'offset');
  if (offset) result = result.slice(Number(offset.values?.[0] ?? 0));
  const limit = queries.find((q) => q.method === 'limit');
  return result.slice(0, limit ? Number(limit.values?.[0]) : defaultLimit);
}
