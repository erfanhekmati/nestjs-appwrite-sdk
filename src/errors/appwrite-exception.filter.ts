import { type ArgumentsHost, Catch } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { isAppwriteException, toHttpException } from './appwrite-exception.utils.js';

/**
 * Answers an `AppwriteException` with the matching HTTP status instead of
 * `500 Internal Server Error` (see `toHttpException()`), and passes every
 * other error on to Nest's default handling.
 *
 * Register it for HTTP apps:
 *
 * ```ts
 * providers: [{ provide: APP_FILTER, useClass: AppwriteExceptionFilter }]
 * ```
 *
 * In WebSocket and microservice contexts it rethrows the mapped exception
 * for that transport's own handling.
 */
@Catch()
export class AppwriteExceptionFilter extends BaseExceptionFilter {
  override catch(exception: unknown, host: ArgumentsHost): void {
    const mapped = isAppwriteException(exception) ? toHttpException(exception) : exception;
    if (host.getType() !== 'http') {
      throw mapped;
    }
    super.catch(mapped, host);
  }
}
