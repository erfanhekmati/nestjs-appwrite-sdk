import { describe, expect, it } from 'vitest';
import {
  ownerPermissions,
  publicReadPermissions,
  signedInReadPermissions,
  teamPermissions,
} from '../../src/index.js';

describe('permission helpers', () => {
  it('builds owner, team, signed-in and public permissions', () => {
    expect(ownerPermissions('u1')).toEqual([
      'read("user:u1")',
      'update("user:u1")',
      'delete("user:u1")',
    ]);
    expect(ownerPermissions('u1', { write: false })).toEqual(['read("user:u1")']);
    expect(teamPermissions('t1')).toEqual(['read("team:t1")']);
    expect(teamPermissions('t1', { role: 'owner', write: true })).toEqual([
      'read("team:t1/owner")',
      'update("team:t1/owner")',
      'delete("team:t1/owner")',
    ]);
    expect(signedInReadPermissions()).toEqual(['read("users")']);
    expect(publicReadPermissions()).toEqual(['read("any")']);
  });

  it('refuses IDs that could inject other roles', () => {
    expect(() => ownerPermissions('x"), read("any')).toThrow(/user ID/);
    expect(() => teamPermissions('')).toThrow(/team ID/);
    expect(() => teamPermissions('t1', { role: 'a/b' })).toThrow(/role/);
    expect(() => ownerPermissions('a'.repeat(37))).toThrow(/user ID/);
  });
});
