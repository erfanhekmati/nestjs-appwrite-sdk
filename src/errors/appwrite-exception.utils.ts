import { HttpException, HttpStatus } from '@nestjs/common';

/** Structural type of node-appwrite's `AppwriteException`. */
export interface AppwriteExceptionLike extends Error {
  /** HTTP status, or 0 when no response arrived. */
  code: number;
  /** E.g. `row_not_found`. */
  type: string;
  response: string;
}

/** Checks by shape: `instanceof` fails across node-appwrite's CommonJS and ESM builds. */
export function isAppwriteException(error: unknown): error is AppwriteExceptionLike {
  return (
    error instanceof Error &&
    error.name === 'AppwriteException' &&
    typeof (error as Partial<AppwriteExceptionLike>).code === 'number'
  );
}

export interface ToHttpExceptionOptions {
  /** Adds `appwriteType` to 4xx bodies. Defaults to `true`. */
  exposeType?: boolean;
}

const ERROR_NAMES: Partial<Record<number, string>> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  412: 'Precondition Failed',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  416: 'Range Not Satisfiable',
  429: 'Too Many Requests',
  502: 'Bad Gateway',
};

/**
 * Errors caused by server misconfiguration (key scopes, expired key, wrong
 * project). Mapped to 502: their messages describe the key, and a 401 would
 * make clients sign the user out.
 */
export const APPWRITE_SERVER_SETUP_ERROR_TYPES: ReadonlySet<string> = new Set([
  'general_unauthorized_scope',
  'general_access_forbidden',
  'project_key_expired',
  'project_unknown',
  'project_not_found',
]);

/**
 * Client errors (4xx) keep Appwrite's status and message. Everything else,
 * including `APPWRITE_SERVER_SETUP_ERROR_TYPES`, becomes a generic 502 so
 * upstream details stay server-side. The original is kept as `cause`.
 */
export function toHttpException(
  error: AppwriteExceptionLike,
  options: ToHttpExceptionOptions = {},
): HttpException {
  const isClientError =
    error.code >= 400 && error.code < 500 && !APPWRITE_SERVER_SETUP_ERROR_TYPES.has(error.type);
  const status = isClientError ? error.code : HttpStatus.BAD_GATEWAY;
  const message = isClientError
    ? error.message || ERROR_NAMES[status] || 'Request failed'
    : 'The Appwrite service did not complete the request';

  const body: Record<string, unknown> = {
    statusCode: status,
    error: ERROR_NAMES[status] ?? 'Error',
    message,
  };
  if ((options.exposeType ?? true) && isClientError && error.type) {
    body.appwriteType = error.type;
  }

  return new HttpException(body, status, { cause: error });
}
