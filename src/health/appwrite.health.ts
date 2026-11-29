import { Injectable, Logger, Module } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { HealthIndicatorService, TerminusModule } from '@nestjs/terminus';
import { DEFAULT_CONNECTION, getAppwriteClientFactoryToken } from '../core/appwrite.constants.js';
import type { AppwriteClientFactory } from '../client/appwrite-client.factory.js';

export interface AppwritePingCheckOptions {
  connection?: string;
  /**
   * Include the underlying error message in the result. Off by default because
   * health endpoints are often public; the error is always logged.
   */
  exposeError?: boolean;
}

const PING_FAILED = 'Appwrite did not answer the ping';

/** Terminus indicator backed by Appwrite's `/ping`, which needs no API key. */
@Injectable()
export class AppwriteHealthIndicator {
  private readonly logger = new Logger('AppwriteHealthIndicator');

  constructor(
    private readonly health: HealthIndicatorService,
    private readonly moduleRef: ModuleRef,
  ) {}

  /** Returns a Terminus attempt, so `.withTimeout()` and friends still apply. */
  pingCheck<const TKey extends string = 'appwrite'>(
    key: TKey = 'appwrite' as TKey,
    options: AppwritePingCheckOptions = {},
  ) {
    const connection = options.connection ?? DEFAULT_CONNECTION;
    const attempt = this.health
      .check(key)
      .attempt(async () => {
        const clients = this.moduleRef.get<AppwriteClientFactory>(
          getAppwriteClientFactoryToken(connection),
          { strict: false },
        );
        try {
          await clients.createClient().ping();
        } catch (error) {
          this.logger.error(
            `Ping of connection "${connection}" failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          throw error;
        }
      })
      .withData({ connection });
    return options.exposeError ? attempt : attempt.withFailureData({ message: PING_FAILED });
  }
}

/** Re-exports `TerminusModule` so `HealthCheckService` is injectable alongside. */
@Module({
  imports: [TerminusModule],
  providers: [AppwriteHealthIndicator],
  exports: [AppwriteHealthIndicator, TerminusModule],
})
export class AppwriteHealthModule {}
