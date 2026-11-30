import { describe, expect, it } from 'vitest';
import {
  insecureTransportWarnings,
  resolveAppwriteOptions,
} from '../../src/core/appwrite.options.js';
import { MemoryLimitStore } from '../../src/session/rate-limit/memory-limit-store.js';

const base = { endpoint: 'https://fra.cloud.appwrite.io/v1', projectId: 'p1' };

describe('resolveAppwriteOptions', () => {
  it('fills in defaults and trims the endpoint', () => {
    const resolved = resolveAppwriteOptions(
      { ...base, endpoint: 'https://fra.cloud.appwrite.io/v1/' },
      'default',
    );
    expect(resolved).toMatchObject({
      endpoint: 'https://fra.cloud.appwrite.io/v1',
      sessionCookieName: 'a_session_p1',
      trustProxy: false,
      auth: { cacheTtl: 0, cacheMaxEntries: 1000 },
    });
  });

  it.each([
    [{ ...base, endpoint: 'not a url' }, /endpoint/],
    [{ ...base, endpoint: 'ftp://x/v1' }, /http or https/],
    [{ ...base, projectId: ' ' }, /projectId/],
    [{ ...base, apiKey: '' }, /apiKey/],
    [{ ...base, auth: { cacheTtl: -1 } }, /cacheTtl/],
    [{ ...base, auth: { cacheMaxEntries: 0 } }, /cacheMaxEntries/],
  ])('rejects invalid options %#', (options, message) => {
    expect(() => resolveAppwriteOptions(options as never, 'main')).toThrow(message);
  });

  it('normalises trusted origins and rejects values that are not origins', () => {
    const resolved = resolveAppwriteOptions(
      { ...base, csrf: { trustedOrigins: ['https://App.Example.com/', 'http://localhost:3000'] } },
      'default',
    );
    expect([...resolved.csrf.trustedOrigins]).toEqual([
      'https://app.example.com',
      'http://localhost:3000',
    ]);
    expect(resolved.csrf.enabled).toBe(true);
    expect(() =>
      resolveAppwriteOptions({ ...base, csrf: { trustedOrigins: ['app.example.com'] } }, 'default'),
    ).toThrow(/trustedOrigins/);
  });

  it('turns CSRF protection and cookie sessions off on request', () => {
    const resolved = resolveAppwriteOptions(
      { ...base, csrf: false, sessionCookieName: false },
      'default',
    );
    expect(resolved.csrf.enabled).toBe(false);
    expect(resolved.sessionCookieName).toBe(false);
    expect(() => resolveAppwriteOptions({ ...base, sessionCookieName: '' }, 'default')).toThrow(
      /sessionCookieName/,
    );
  });

  it('keeps secrets out of logs and JSON, but readable in code', async () => {
    const { inspect } = await import('node:util');
    const limitStore = Object.assign(new MemoryLimitStore(), {
      client: { password: 'redis-password' },
    });
    const resolved = resolveAppwriteOptions(
      {
        ...base,
        apiKey: 'standard_secret_key',
        webhooks: { rows: { url: 'https://api.example.com/hook', signatureKey: 'webhook-secret' } },
        limitStore,
      },
      'default',
    );
    expect(resolved.apiKey).toBe('standard_secret_key');
    expect(resolved.limitStore).toBe(limitStore);
    expect(resolved.webhooks.rows!.signatureKeys).toEqual(['webhook-secret']);
    for (const text of [
      JSON.stringify(resolved),
      inspect(resolved),
      `${JSON.stringify({ resolved })}`,
    ]) {
      expect(text).not.toContain('standard_secret_key');
      expect(text).not.toContain('webhook-secret');
      expect(text).not.toContain('redis-password');
      expect(text).toContain('[hidden]');
    }
  });

  it('checks the limit store and what to do when it fails', () => {
    const resolve = (options: object) => resolveAppwriteOptions({ ...base, ...options }, 'default');

    expect(resolve({}).limitStoreFailure).toBe('refuse');
    expect(resolve({}).limitStore).toBeUndefined();
    expect(resolve({ limitStoreFailure: 'memory' }).limitStoreFailure).toBe('memory');
    expect(() => resolve({ limitStore: { count() {} } })).toThrow(/"limitStore" must have/);
    expect(() => resolve({ limitStore: null })).toThrow(/"limitStore" must have/);
    expect(() => resolve({ limitStoreFailure: 'allow' })).toThrow(/"limitStoreFailure" must be/);
  });

  it('names the connection in errors', () => {
    expect(() => resolveAppwriteOptions({ ...base, projectId: '' }, 'analytics')).toThrow(
      /"analytics"/,
    );
  });
});

describe('insecureTransportWarnings', () => {
  const warn = (options: object, env?: string) =>
    insecureTransportWarnings(resolveAppwriteOptions({ ...base, ...options }, 'default'), env);

  it('warns about plain http on a public host', () => {
    expect(warn({ endpoint: 'http://appwrite.example.com/v1', apiKey: 'k' })[0]).toMatch(
      /API key and user sessions travel unencrypted/,
    );
  });

  it('accepts plain http on local and private hosts', () => {
    for (const endpoint of [
      'http://localhost/v1',
      'http://127.0.0.1:8080/v1',
      'http://[::1]/v1',
      'http://appwrite/v1',
      'http://10.0.0.5/v1',
      'http://192.168.1.2/v1',
      'http://172.20.0.3/v1',
      'http://appwrite.internal/v1',
    ]) {
      expect(warn({ endpoint }), endpoint).toEqual([]);
    }
    expect(warn({ endpoint: 'http://172.32.0.1/v1' })).toHaveLength(1);
  });

  it('warns about selfSigned only in production', () => {
    expect(warn({ selfSigned: true }, 'development')).toEqual([]);
    expect(warn({ selfSigned: true }, 'production')[0]).toMatch(/selfSigned/);
  });
});
