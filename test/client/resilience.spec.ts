import { Client, ID, TablesDB } from 'node-appwrite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveAppwriteOptions } from '../../src/core/appwrite.options.js';
import { type AppwriteCallInfo, AppwriteClientFactory } from '../../src/index.js';
import { FakeAppwrite } from '../../src/testing/index.js';

describe('retries and instrumentation', () => {
  let fake: FakeAppwrite;
  beforeAll(async () => {
    fake = await FakeAppwrite.start();
  });
  afterAll(() => fake.close());
  beforeEach(() => fake.reset());

  const db = { databaseId: 'main', tableId: 'notes' };
  const tablesWith = (options: object) =>
    new TablesDB(
      new AppwriteClientFactory(
        resolveAppwriteOptions({ ...fake.moduleOptions(), ...options }, 'default'),
        'default',
      ).createAdminClient(),
    );
  const rowCalls = () => fake.requests.filter((r) => r.path === '/tablesdb/main/tables/notes/rows');

  it('retries reads that hit an outage or a rate limit', async () => {
    fake.fail({ method: 'GET', path: '/tablesdb/main/tables/notes/rows', status: 503, times: 1 });
    fake.fail({ method: 'GET', path: '/tablesdb/main/tables/notes/rows', status: 429, times: 1 });
    const tables = tablesWith({ retry: { attempts: 2, minDelay: 1, maxDelay: 2 } });
    await expect(tables.listRows(db)).resolves.toMatchObject({ total: 0 });
    expect(rowCalls()).toHaveLength(3);
  });

  it('gives up after the configured attempts', async () => {
    fake.fail({ method: 'GET', path: '/tablesdb/main/tables/notes/rows', status: 503, times: 5 });
    await expect(
      tablesWith({ retry: { attempts: 1, minDelay: 1, maxDelay: 1 } }).listRows(db),
    ).rejects.toMatchObject({ code: 503 });
    expect(rowCalls()).toHaveLength(2);
  });

  it('never retries writes or client errors', async () => {
    const tables = tablesWith({ retry: { minDelay: 1, maxDelay: 1 } });
    fake.fail({ method: 'POST', path: '/tablesdb/main/tables/notes/rows', status: 503 });
    await expect(tables.createRow({ ...db, rowId: ID.unique(), data: {} })).rejects.toMatchObject({
      code: 503,
    });
    fake.fail({ method: 'GET', path: '/tablesdb/main/tables/notes/rows', status: 400 });
    await expect(tables.listRows(db)).rejects.toMatchObject({ code: 400 });
    expect(rowCalls()).toHaveLength(2);
  });

  it('is off by default', async () => {
    fake.fail({ method: 'GET', path: '/tablesdb/main/tables/notes/rows', status: 503 });
    await expect(tablesWith({}).listRows(db)).rejects.toMatchObject({ code: 503 });
    expect(rowCalls()).toHaveLength(1);
  });

  it('reports every attempt to the instrument hook, without query strings', async () => {
    const seen: AppwriteCallInfo[] = [];
    const outcomes: string[] = [];
    const instrument = vi.fn(async <T>(call: AppwriteCallInfo, run: () => Promise<T>) => {
      seen.push(call);
      try {
        const result = await run();
        outcomes.push('ok');
        return result;
      } catch (error) {
        outcomes.push('error');
        throw error;
      }
    });
    fake.fail({ method: 'GET', path: '/tablesdb/main/tables/notes/rows', status: 502 });
    await tablesWith({ instrument, retry: { minDelay: 1, maxDelay: 1 } }).listRows({
      ...db,
      queries: ['{"method":"limit","values":[1]}'],
    });
    expect(seen).toEqual([
      {
        connection: 'default',
        method: 'GET',
        path: '/v1/tablesdb/main/tables/notes/rows',
        attempt: 1,
      },
      {
        connection: 'default',
        method: 'GET',
        path: '/v1/tablesdb/main/tables/notes/rows',
        attempt: 2,
      },
    ]);
    expect(outcomes).toEqual(['error', 'ok']);
  });

  it('validates retry options', () => {
    expect(() =>
      resolveAppwriteOptions({ ...fake.moduleOptions(), retry: { attempts: 99 } }, 'd'),
    ).toThrow(/attempts/);
    expect(() =>
      resolveAppwriteOptions({ ...fake.moduleOptions(), instrument: 'x' as never }, 'd'),
    ).toThrow(/instrument/);
  });

  it('leaves clients untouched when neither is configured', () => {
    const client = new AppwriteClientFactory(
      resolveAppwriteOptions(fake.moduleOptions(), 'd'),
      'd',
    ).createClient();
    expect(client.call).toBe(Client.prototype.call);
  });
});
