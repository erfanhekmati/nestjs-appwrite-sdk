import { Injectable, Logger, Module } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { HealthIndicatorService, TerminusModule } from '@nestjs/terminus';
import { DEFAULT_CONNECTION, getAppwriteClientFactoryToken } from '../appwrite.constants.js';
import type { AppwriteClientFactory } from '../client/appwrite-client.factory.js';

export interface AppwritePingCheckOptions {
  /** Connection to check. Defaults to the default connection. */
  connection?: string;
  /**
   * Put the real error message in a failed result. Defaults to `false`, since
   * health endpoints are often public and the message can name internal
   * hosts or ports. The real error is logged on the server either way.
   */
  exposeError?: boolean;
}

const PING_FAILED = 'Appwrite did not answer the ping';

/**
 * Terminus health indicator that calls Appwrite's `/ping` endpoint, which
 * needs no API key.
 *
 * @example
 * ```ts
 * @Get('health')
 * @HealthCheck()
 * check() {
 *   return this.health.check([() => this.appwrite.pingCheck('appwrite').withTimeout('2s')]);
 * }
 * ```
 */
@Injectable()
export class AppwriteHealthIndicator {
  private readonly logger = new Logger('AppwriteHealthIndicator');

  constructor(
    private readonly health: HealthIndicatorService,
    private readonly moduleRef: ModuleRef,
  ) {}

  /**
   * Returns a Terminus attempt, so it can be configured further with
   * `.withTimeout()`, `.cacheFor()` or `.degradedAfter()`.
   */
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

/** Provides `AppwriteHealthIndicator` and re-exports `TerminusModule` (for `HealthCheckService`). */
@Module({
  imports: [TerminusModule],
  providers: [AppwriteHealthIndicator],
  exports: [AppwriteHealthIndicator, TerminusModule],
})
export class AppwriteHealthModule {}
