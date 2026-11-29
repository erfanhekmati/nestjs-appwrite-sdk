import { Injectable, Logger, Module, type OnApplicationBootstrap } from '@nestjs/common';
import { DiscoveryModule, DiscoveryService, MetadataScanner } from '@nestjs/core';
import 'reflect-metadata';
import type { AppwriteWebhookEvent } from './appwrite-webhook.guard.js';

const EVENT_PATTERNS_KEY = 'nestjs-appwrite-sdk:event-patterns';

interface EventHandler {
  /** `Class.method`, for logs. */
  name: string;
  /** Patterns split into segments. */
  patterns: string[][];
  run(event: AppwriteWebhookEvent<any>): unknown;
}

/**
 * Runs the method for webhook deliveries whose events match one of the patterns,
 * such as `databases.main.tables.notes.rows.*.create`. A pattern matches a whole
 * event, segment by segment, and `*` stands for any one segment.
 *
 * The class must be a singleton provider or controller, and something has to
 * call `AppwriteEventDispatcher.dispatch()`. The payload isn't validated, and
 * deliveries can repeat, so handlers must be idempotent.
 */
export function OnAppwriteEvent(...patterns: string[]): MethodDecorator {
  if (!patterns.length || patterns.some((pattern) => pattern.split('.').includes(''))) {
    throw new Error(
      'nestjs-appwrite-sdk: @OnAppwriteEvent() needs event patterns such as "users.*.create".',
    );
  }
  return (_target, _property, descriptor) => {
    const method = descriptor.value as object;
    const existing: string[] = Reflect.getMetadata(EVENT_PATTERNS_KEY, method) ?? [];
    Reflect.defineMetadata(EVENT_PATTERNS_KEY, [...existing, ...patterns], method);
  };
}

/** Sends verified webhook deliveries to `@OnAppwriteEvent()` methods. */
@Injectable()
export class AppwriteEventDispatcher implements OnApplicationBootstrap {
  private readonly logger = new Logger('AppwriteEvents');
  private handlers?: EventHandler[];

  constructor(private readonly discovery: DiscoveryService) {}

  /** Finds the handlers at startup, so a misplaced one stops the app there. */
  onApplicationBootstrap(): void {
    this.discover();
  }

  /**
   * Runs every matching handler once, concurrently, and waits for all of them.
   * Pass only events from an `@AppwriteWebhook()` route, which are verified.
   *
   * @throws AggregateError when any handler fails, which a webhook route answers
   * with `500`
   */
  async dispatch(event: AppwriteWebhookEvent<any>): Promise<void> {
    const received = event.events.map((name) => name.split('.'));
    const matched = this.discover().filter(({ patterns }) =>
      patterns.some((pattern) => received.some((segments) => matches(pattern, segments))),
    );
    // `async` turns a synchronous throw into a rejection too.
    const results = await Promise.allSettled(matched.map(async (handler) => handler.run(event)));

    const errors: unknown[] = [];
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') return;
      const error: unknown = result.reason;
      this.logger.error(
        `${matched[index]!.name} failed: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
      errors.push(error);
    });
    // Not rethrown as is: a handler's 404 would otherwise answer Appwrite.
    if (errors.length) {
      throw new AggregateError(
        errors,
        `nestjs-appwrite-sdk: ${errors.length} Appwrite event handler(s) failed.`,
      );
    }
  }

  private discover(): EventHandler[] {
    return (this.handlers ??= this.findHandlers());
  }

  private findHandlers(): EventHandler[] {
    const scanner = new MetadataScanner();
    const seen = new Set<object>();
    const handlers: EventHandler[] = [];
    for (const wrapper of [...this.discovery.getProviders(), ...this.discovery.getControllers()]) {
      const instance: unknown = wrapper.instance;
      const singleton = wrapper.isDependencyTreeStatic() && !wrapper.isTransient;
      // A scoped provider has no instance to inspect yet, only its class.
      const prototype: Record<string, unknown> | null | undefined = !singleton
        ? wrapper.metatype?.prototype
        : typeof instance === 'object' && instance !== null
          ? Object.getPrototypeOf(instance)
          : null;
      // Aliases share an instance, which must not handle an event twice.
      if (!prototype || (singleton && seen.has(instance as object))) continue;
      if (singleton) seen.add(instance as object);

      for (const method of scanner.getAllMethodNames(prototype)) {
        const patterns: string[] | undefined = Reflect.getMetadata(
          EVENT_PATTERNS_KEY,
          prototype[method] as object,
        );
        if (!patterns) continue;
        const name = `${prototype.constructor.name}.${method}`;
        if (!singleton) {
          throw new Error(
            `nestjs-appwrite-sdk: @OnAppwriteEvent() on ${name} needs a singleton, not a request or transient scope.`,
          );
        }
        const target = instance as Record<string, (event: AppwriteWebhookEvent<any>) => unknown>;
        handlers.push({
          name,
          patterns: patterns.map((pattern) => pattern.split('.')),
          run: (event) => target[method]!(event),
        });
      }
    }
    return handlers;
  }
}

function matches(pattern: string[], event: string[]): boolean {
  return (
    pattern.length === event.length &&
    pattern.every((segment, index) => segment === '*' || segment === event[index])
  );
}

/** Provides `AppwriteEventDispatcher`. Handlers are found in every module. */
@Module({
  imports: [DiscoveryModule],
  providers: [AppwriteEventDispatcher],
  exports: [AppwriteEventDispatcher],
})
export class AppwriteEventsModule {}
