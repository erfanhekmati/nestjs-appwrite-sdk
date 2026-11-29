import { describe, expect, it } from 'vitest';
import { isCrossOriginRequest } from '../../src/index.js';

describe('isCrossOriginRequest', () => {
  const none = new Set<string>();
  const post = (headers: Record<string, string>) => ({ method: 'POST', headers });

  it('never flags safe methods or requests without a method', () => {
    expect(
      isCrossOriginRequest({ method: 'GET', headers: { 'sec-fetch-site': 'cross-site' } }, none),
    ).toBe(false);
    expect(isCrossOriginRequest({ headers: { 'sec-fetch-site': 'cross-site' } }, none)).toBe(false);
  });

  it('trusts Sec-Fetch-Site first', () => {
    expect(isCrossOriginRequest(post({ 'sec-fetch-site': 'same-origin' }), none)).toBe(false);
    expect(isCrossOriginRequest(post({ 'sec-fetch-site': 'none' }), none)).toBe(false);
    expect(isCrossOriginRequest(post({ 'sec-fetch-site': 'same-site' }), none)).toBe(true);
    // A matching Origin does not overrule the browser's own verdict.
    expect(
      isCrossOriginRequest(
        post({
          'sec-fetch-site': 'cross-site',
          origin: 'https://api.example.com',
          host: 'api.example.com',
        }),
        none,
      ),
    ).toBe(true);
  });

  it('falls back to comparing Origin with Host', () => {
    expect(
      isCrossOriginRequest(
        post({ origin: 'https://api.example.com', host: 'api.example.com' }),
        none,
      ),
    ).toBe(false);
    expect(
      isCrossOriginRequest(post({ origin: 'https://evil.example', host: 'api.example.com' }), none),
    ).toBe(true);
    expect(isCrossOriginRequest(post({ origin: 'null', host: 'api.example.com' }), none)).toBe(
      true,
    );
    expect(isCrossOriginRequest(post({}), none)).toBe(false);
  });

  it('allows trusted origins', () => {
    const trusted = new Set(['https://app.example.com']);
    expect(
      isCrossOriginRequest(
        post({ 'sec-fetch-site': 'same-site', origin: 'https://app.example.com' }),
        trusted,
      ),
    ).toBe(false);
  });
});
