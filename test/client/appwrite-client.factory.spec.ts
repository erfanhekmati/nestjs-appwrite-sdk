import { describe, expect, it } from 'vitest';
import { resolveAppwriteOptions } from '../../src/core/appwrite.options.js';
import { AppwriteClientFactory } from '../../src/index.js';

const base = { endpoint: 'https://fra.cloud.appwrite.io/v1', projectId: 'p1' };

describe('AppwriteClientFactory', () => {
  const headersOf = (client: ReturnType<AppwriteClientFactory['createClient']>) =>
    client.prepareRequest('GET', new URL('https://fra.cloud.appwrite.io/v1/account')).options
      .headers as Record<string, string>;

  it('creates admin clients with the key and forwards the request user agent', () => {
    const factory = new AppwriteClientFactory(
      resolveAppwriteOptions({ ...base, apiKey: 'k' }, 'default'),
      'default',
    );
    const headers = headersOf(
      factory.createAdminClient({ headers: { 'user-agent': 'Browser/1.0' }, ip: '203.0.113.7' }),
    );
    expect(headers['X-Appwrite-Key']).toBe('k');
    expect(headers['X-Forwarded-User-Agent']).toBe('Browser/1.0');
    expect(headers['X-Forwarded-IP']).toBeUndefined();
  });

  it('forwards the IP only with trustProxy', () => {
    const factory = new AppwriteClientFactory(
      resolveAppwriteOptions({ ...base, apiKey: 'k', trustProxy: true }, 'default'),
      'default',
    );
    expect(
      headersOf(factory.createAdminClient({ headers: {}, ip: '203.0.113.7' }))['X-Forwarded-IP'],
    ).toBe('203.0.113.7');
  });

  it('refuses to create an admin client without an API key', () => {
    const factory = new AppwriteClientFactory(resolveAppwriteOptions(base, 'default'), 'default');
    expect(() => factory.createAdminClient()).toThrow(/apiKey/);
  });

  it('creates session and JWT clients without the key', () => {
    const factory = new AppwriteClientFactory(
      resolveAppwriteOptions({ ...base, apiKey: 'k' }, 'default'),
      'default',
    );
    const session = headersOf(factory.createSessionClient('s1'));
    expect(session['X-Appwrite-Session']).toBe('s1');
    expect(session['X-Appwrite-Key']).toBeUndefined();
    expect(headersOf(factory.createJwtClient('a.b.c'))['X-Appwrite-JWT']).toBe('a.b.c');
  });

  it('gives each call its own client', () => {
    const factory = new AppwriteClientFactory(resolveAppwriteOptions(base, 'default'), 'default');
    expect(factory.createSessionClient('a')).not.toBe(factory.createSessionClient('a'));
  });
});
