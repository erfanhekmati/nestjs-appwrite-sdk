import { HttpException, HttpStatus } from '@nestjs/common';

/** The fields of node-appwrite's `AppwriteException`. */
export interface AppwriteExceptionLike extends Error {
  /** HTTP status Appwrite answered with, or `0` when no response was received. */
  code: number;
  /** Appwrite error type, for example `document_not_found`. */
  type: string;
  /** Raw response body. */
  response: string;
}

/**
 * Whether an error is an `AppwriteException`.
 *
 * Checks the error's shape instead of `instanceof`, because `node-appwrite`
 * ships separate CommonJS and ESM builds and an app can load either one.
 */
export function isAppwriteException(error: unknown): error is AppwriteExceptionLike {
  return (
    error instanceof Error &&
    error.name === 'AppwriteException' &&
    typeof (error as Partial<AppwriteExceptionLike>).code === 'number'
  );
}

export interface ToHttpExceptionOptions {
  /** Include Appwrite's error `type` in the response body. Defaults to `true`. */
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
 * Appwrite error types that mean the server itself is set up wrong (its API
 * key lacks a scope or has expired, or the project ID is wrong), not that the
 * end user did something wrong. Their messages name the key's role, scopes and
 * project, and a `401` would make a frontend sign the user out.
 */
export const APPWRITE_SERVER_SETUP_ERROR_TYPES: ReadonlySet<string> = new Set([
  'general_unauthorized_scope',
  'general_access_forbidden',
  'project_key_expired',
  'project_unknown',
  'project_not_found',
]);

/**
 * Turns an `AppwriteException` into the matching Nest `HttpException`.
 *
 * A 4xx keeps its status and Appwrite's message, which describes the
 * request (for example "Row with the requested ID could not be found.").
 * These become `502 Bad Gateway` with a generic message instead, so internal
 * details do not reach the client:
 *
 * - a 5xx, a redirect, or no response at all;
 * - an error caused by the server's own setup (see `APPWRITE_SERVER_SETUP_ERROR_TYPES`).
 *
 * The original error is kept as `cause`.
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
