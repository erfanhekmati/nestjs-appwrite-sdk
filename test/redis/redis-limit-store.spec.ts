import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type RedisEval, RedisLimitStore } from '../../src/redis/index.js';

const a = { group: 'p:sign-in:address', key: 'aa', max: 2, windowMs: 1000 };
const b = { group: 'p:sign-in:account', key: 'bb', max: 5, windowMs: 2000 };
const keys = [
  'nestjs-appwrite:{limits}:p:sign-in:address:aa',
  'nestjs-appwrite:{limits}:p:sign-in:account:bb',
];

// What the scripts do on a server is in test/session/rate-limit/limit-stores.spec.ts.
describe('RedisLimitStore', () => {
  it('calls ioredis with the number of keys, the keys and the arguments', async () => {
    const client = { call: vi.fn(), eval: vi.fn().mockResolvedValue([1, 'w1', 'w2']) };

    const result = await new RedisLimitStore(client).count([a, b]);

    expect(result).toEqual({ allowed: true, windows: ['w1', 'w2'] });
    const [script, ...rest] = client.eval.mock.calls[0]!;
    expect(script).toContain('HINCRBY');
    expect(rest).toEqual([2, ...keys, expect.any(String), '2', '1000', '5', '2000']);
    expect(client.call).not.toHaveBeenCalled();
  });

  it('calls node-redis with keys and arguments', async () => {
    const client = { eval: vi.fn().mockResolvedValue([0, 1500]) };

    const result = await new RedisLimitStore(client).count([a, b]);

    expect(result).toEqual({ allowed: false, retryAfterMs: 1500 });
    expect(client.eval.mock.calls[0]![1]).toEqual({
      keys,
      arguments: [expect.any(String), '2', '1000', '5', '2000'],
    });
  });

  it('takes a function for other clients', async () => {
    const run = vi.fn<RedisEval>().mockResolvedValue(1);
    const store = new RedisLimitStore(run, { prefix: 'shop' });

    await store.takeBack([a, b], ['w1', 'w2']);
    await store.reset(a);

    const own = keys.map((key) => key.replace('nestjs-appwrite', 'shop'));
    expect(run.mock.calls.map(([, ...rest]) => rest)).toEqual([
      [own, ['w1', 'w2']],
      [[own[0]], []],
    ]);
  });

  it('reads replies that arrive as text or buffers', async () => {
    const run = vi.fn<RedisEval>();
    const store = new RedisLimitStore(run);

    run.mockResolvedValueOnce(['0', '1500']);
    expect(await store.count([a])).toEqual({ allowed: false, retryAfterMs: 1500 });
    run.mockResolvedValueOnce([Buffer.from('1'), Buffer.from('w1')]);
    expect(await store.count([a])).toEqual({ allowed: true, windows: ['w1'] });
  });

  it.each([[null], [undefined], ['OK'], [[]], [[1]], [[2, 'w1']], [[0, 'soon']], [[1, null]]])(
    'rejects the reply %j',
    async (reply) => {
      await expect(new RedisLimitStore(async () => reply).count([a])).rejects.toThrow(/Redis/);
    },
  );

  it('rejects when the client rejects or throws', async () => {
    const rejecting = new RedisLimitStore(() => Promise.reject(new Error('down')));
    const throwing = new RedisLimitStore({
      eval: () => {
        throw new Error('closed');
      },
    });

    await expect(rejecting.count([a])).rejects.toThrow('down');
    await expect(throwing.count([a])).rejects.toThrow('closed');
    await expect(throwing.reset(a)).rejects.toThrow('closed');
  });

  it.each([0, -1, Number.NaN, Infinity])('refuses a timeout of %s', (timeout) => {
    expect(() => new RedisLimitStore(async () => [1, 'w'], { timeout })).toThrow(/timeout/);
  });

  it.each([undefined, null, {}, 'redis://localhost'])('refuses the client %j', (client) => {
    expect(() => new RedisLimitStore(client as never)).toThrow(/needs an ioredis or node-redis/);
  });

  describe('when Redis does not answer', () => {
    let answer: (reply: unknown) => void;
    const run = vi.fn<RedisEval>();
    const store = new RedisLimitStore(run, { timeout: 20 });
    beforeEach(() => {
      run.mockReset();
      run.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      run.mockResolvedValue(1);
    });

    it('gives up after the timeout', async () => {
      await expect(store.count([a])).rejects.toThrow('did not answer within 20 ms');
    });

    it('takes back a count that Redis ran after all', async () => {
      await store.count([a, b]).catch(() => {});

      answer([1, 'w1', 'w2']);

      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      expect(run.mock.calls[1]!.slice(1)).toEqual([keys, ['w1', 'w2']]);
    });

    it('takes nothing back when the late answer was no', async () => {
      await store.count([a]).catch(() => {});

      answer([0, 1500]);
      await new Promise((resolve) => setImmediate(resolve));

      expect(run).toHaveBeenCalledTimes(1);
    });
  });
});
