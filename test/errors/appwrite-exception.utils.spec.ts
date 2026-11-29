import { HttpException } from '@nestjs/common';
import { AppwriteException } from 'node-appwrite';
import { describe, expect, it } from 'vitest';
import {
  APPWRITE_SERVER_SETUP_ERROR_TYPES,
  isAppwriteException,
  toHttpException,
} from '../../src/index.js';

describe('toHttpException', () => {
  it('detects AppwriteException by shape', () => {
    expect(isAppwriteException(new AppwriteException('x', 404, 'row_not_found'))).toBe(true);
    const lookalike = Object.assign(new Error('x'), { name: 'AppwriteException', code: 404 });
    expect(isAppwriteException(lookalike)).toBe(true);
    expect(isAppwriteException(new Error('x'))).toBe(false);
    expect(isAppwriteException({ name: 'AppwriteException', code: 1 })).toBe(false);
  });

  it('keeps 4xx status, message and type', () => {
    const http = toHttpException(new AppwriteException('Row not found', 404, 'row_not_found'));
    expect(http).toBeInstanceOf(HttpException);
    expect(http.getStatus()).toBe(404);
    expect(http.getResponse()).toEqual({
      statusCode: 404,
      error: 'Not Found',
      message: 'Row not found',
      appwriteType: 'row_not_found',
    });
  });

  it('maps 429 to Too Many Requests', () => {
    expect(
      toHttpException(
        new AppwriteException('Rate limit', 429, 'general_rate_limit_exceeded'),
      ).getStatus(),
    ).toBe(429);
  });

  it.each([...APPWRITE_SERVER_SETUP_ERROR_TYPES])(
    'treats %s as a server problem, not a client error',
    (type) => {
      const error = new AppwriteException('role: applications missing scopes', 401, type);
      const http = toHttpException(error);
      expect(http.getStatus()).toBe(502);
      expect(JSON.stringify(http.getResponse())).not.toContain('scopes');
    },
  );

  it('can hide the Appwrite type', () => {
    const body = toHttpException(new AppwriteException('x', 409, 'row_already_exists'), {
      exposeType: false,
    }).getResponse();
    expect(body).not.toHaveProperty('appwriteType');
  });

  it.each([500, 503, 0, 302])('hides upstream details for code %i', (code) => {
    const error = new AppwriteException('secret internals', code, 'general_unknown');
    const http = toHttpException(error);
    expect(http.getStatus()).toBe(502);
    expect(JSON.stringify(http.getResponse())).not.toContain('secret internals');
    expect(http.cause).toBe(error);
  });
});
