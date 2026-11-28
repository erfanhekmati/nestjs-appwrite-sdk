import { type ArgumentsHost, Catch } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { isAppwriteException, toHttpException } from './appwrite-exception.utils.js';

/**
 * Maps `AppwriteException` via `toHttpException()` and defers everything else
 * to Nest. Outside HTTP it rethrows the mapped error for the transport to handle.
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
