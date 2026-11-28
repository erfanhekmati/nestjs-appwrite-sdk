import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  UseGuards,
  applyDecorators,
  createParamDecorator,
} from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import { DEFAULT_CONNECTION, getAppwriteOptionsToken } from '../appwrite.constants.js';
import type { ResolvedAppwriteOptions } from '../appwrite.options.js';
import { Public } from '../auth/auth.decorators.js';
import { type RequestLike, readHeader } from '../client/request-credentials.js';

const WEBHOOK_KEY = 'nestjs-appwrite-sdk:webhook';
const WEBHOOK_EVENT = Symbol.for('nestjs-appwrite-sdk:webhook-event');

/** A verified webhook delivery. */
export interface AppwriteWebhookEvent<Payload = Record<string, unknown>> {
  /** ID of the webhook (`X-Appwrite-Webhook-Id`). */
  webhookId: string;
  /** Name of the webhook (`X-Appwrite-Webhook-Name`). */
  webhookName: string;
  /** Events that triggered this delivery, such as `databases.main.tables.notes.rows.*.create`. */
  events: string[];
  projectId: string;
  /** User who triggered it, or `undefined` for API keys and guests. */
  userId?: string;
  /** The parsed JSON body: the resource the event is about. */
  payload: Payload;
}

interface WebhookTarget {
  name: string;
  connection: string;
}

type WebhookRequest = RequestLike & {
  rawBody?: Buffer | string;
  body?: unknown;
  [WEBHOOK_EVENT]?: AppwriteWebhookEvent;
};

/**
 * Accepts the route only for requests that Appwrite signed with the webhook's
 * signature key (HMAC-SHA1 of the webhook URL followed by the raw body).
 * Use it through `@AppwriteWebhook()`.
 *
 * Appwrite sends no timestamp, so a captured delivery can be replayed. Make
 * handlers idempotent, for example by remembering the payload's `$id` and
 * `$updatedAt`.
 */
@Injectable()
export class AppwriteWebhookGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly moduleRef: ModuleRef,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const target = this.reflector.getAllAndOverride<WebhookTarget | undefined>(WEBHOOK_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!target) {
      throw new Error(
        'nestjs-appwrite-sdk: AppwriteWebhookGuard needs @AppwriteWebhook() on the route.',
      );
    }
    if (context.getType() !== 'http') {
      throw new Error('nestjs-appwrite-sdk: Appwrite webhooks arrive over HTTP only.');
    }

    const options = this.moduleRef.get<ResolvedAppwriteOptions>(
      getAppwriteOptionsToken(target.connection),
      {
        strict: false,
      },
    );
    const webhook = options.webhooks[target.name];
    if (!webhook) {
      throw new Error(
        `nestjs-appwrite-sdk (connection "${target.connection}"): no webhook "${target.name}" in the "webhooks" option.`,
      );
    }

    const request = context.switchToHttp().getRequest<WebhookRequest>();
    const raw = request.rawBody;
    if (raw === undefined) {
      throw new Error(
        'nestjs-appwrite-sdk: webhook verification needs the raw body. Create the app with NestFactory.create(AppModule, { rawBody: true }).',
      );
    }

    const headers = request.headers ?? {};
    const signature = readHeader(headers, 'x-appwrite-webhook-signature');
    if (
      !signature ||
      !webhook.signatureKeys.some((key) => verify(webhook.url, raw, key, signature))
    ) {
      throw new UnauthorizedException('Invalid webhook signature');
    }
    const projectId = readHeader(headers, 'x-appwrite-webhook-project-id') ?? '';
    if (projectId && projectId !== options.projectId) {
      throw new UnauthorizedException('Webhook is for another project');
    }

    request[WEBHOOK_EVENT] = {
      webhookId: readHeader(headers, 'x-appwrite-webhook-id') ?? '',
      webhookName: readHeader(headers, 'x-appwrite-webhook-name') ?? '',
      events: (readHeader(headers, 'x-appwrite-webhook-events') ?? '')
        .split(',')
        .map((event) => event.trim())
        .filter(Boolean),
      projectId,
      userId: readHeader(headers, 'x-appwrite-webhook-user-id') || undefined,
      payload: (request.body ?? {}) as Record<string, unknown>,
    };
    return true;
  }
}

/** Computes Appwrite's webhook signature: base64 HMAC-SHA1 of the URL followed by the body. */
export function signAppwriteWebhook(
  url: string,
  body: Buffer | string,
  signatureKey: string,
): string {
  return createHmac('sha1', signatureKey)
    .update(
      Buffer.concat([
        Buffer.from(url, 'utf8'),
        Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'),
      ]),
    )
    .digest('base64');
}

function verify(url: string, body: Buffer | string, key: string, signature: string): boolean {
  const expected = Buffer.from(signAppwriteWebhook(url, body, key));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * Marks a route as the receiver of an Appwrite webhook configured in the
 * `webhooks` option: the route skips `AppwriteAuthGuard` and accepts only
 * requests signed with that webhook's key.
 *
 * @example
 * AppwriteModule.forRoot({ ..., webhooks: { rows: { url: 'https://api.example.com/hooks/rows', signatureKey: env.KEY } } })
 *
 * @Post('hooks/rows')
 * @AppwriteWebhook('rows')
 * onRow(@WebhookEvent() event: AppwriteWebhookEvent<Note>) {}
 */
export function AppwriteWebhook(
  name = 'default',
  connection: string = DEFAULT_CONNECTION,
): MethodDecorator & ClassDecorator {
  return applyDecorators(
    SetMetadata(WEBHOOK_KEY, { name, connection } satisfies WebhookTarget),
    Public(),
    UseGuards(AppwriteWebhookGuard),
  );
}

/** The verified webhook delivery on an `@AppwriteWebhook()` route. */
export const WebhookEvent: () => ParameterDecorator = createParamDecorator(
  (_: unknown, ctx: ExecutionContext) => {
    const event = ctx.switchToHttp().getRequest<WebhookRequest>()[WEBHOOK_EVENT];
    if (!event)
      throw new Error(
        'nestjs-appwrite-sdk: @WebhookEvent() needs @AppwriteWebhook() on the route.',
      );
    return event;
  },
);
