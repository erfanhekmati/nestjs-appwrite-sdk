import { Client, type Models, Query, TablesDB } from 'node-appwrite';
import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import { listAll, paginate } from '../../src/index.js';
import { FakeAppwrite } from '../../src/testing/index.js';

type Note = Models.Row & { title: string; done: boolean };

describe('paginate and listAll', () => {
  let fake: FakeAppwrite;
  let tables: TablesDB;
  const db = { databaseId: 'main', tableId: 'notes' };

  beforeAll(async () => {
    fake = await FakeAppwrite.start();
  });
  afterAll(() => fake.close());
  beforeEach(() => {
    fake.reset();
    for (let i = 0; i < 250; i++) {
      fake.addRow('main', 'notes', {
        $id: `n${String(i).padStart(3, '0')}`,
        title: `#${i}`,
        done: i % 2 === 0,
      });
    }
    tables = new TablesDB(
      new Client().setEndpoint(fake.endpoint).setProject(fake.projectId).setKey(fake.apiKey),
    );
  });

  const fetchOpen = (paging: string[]) =>
    tables.listRows<Note>({
      ...db,
      queries: [Query.equal('done', false), ...paging],
      total: false,
    });

  it('walks every page with a cursor and keeps the row type', async () => {
    const seen: string[] = [];
    for await (const note of paginate(fetchOpen, { pageSize: 40 })) {
      expectTypeOf(note).toEqualTypeOf<Note>();
      seen.push(note.$id);
    }
    expect(seen).toHaveLength(125);
    expect(new Set(seen).size).toBe(125);
    const calls = fake.requests.filter((r) => r.path.endsWith('/rows'));
    expect(calls).toHaveLength(4);
    expect([...calls[1]!.query.values()].some((q) => q.includes('cursorAfter'))).toBe(true);
  });

  it('stops early when the caller breaks out', async () => {
    for await (const _ of paginate(fetchOpen, { pageSize: 10 })) break;
    expect(fake.requests).toHaveLength(1);
  });

  it('collects everything with listAll, and refuses to load more than max', async () => {
    expect(await listAll(fetchOpen)).toHaveLength(125);
    await expect(listAll(fetchOpen, { max: 100 })).rejects.toThrow(/more than 100/);
  });

  it('rejects responses it cannot page through, and bad page sizes', async () => {
    await expect(listAll(async () => ({ total: 0, a: [], b: [] }))).rejects.toThrow(/"a", "b"/);
    await expect(listAll(fetchOpen, { pageSize: 0 })).rejects.toThrow(/pageSize/);
  });

  it('does not loop forever when a server ignores the cursor', async () => {
    const page = { total: 2, rows: [{ $id: 'a' }, { $id: 'b' }] };
    let calls = 0;
    const all = await listAll(async () => (calls++, page), { pageSize: 2 });
    expect(calls).toBe(2);
    expect(all).toHaveLength(4);
  });
});
