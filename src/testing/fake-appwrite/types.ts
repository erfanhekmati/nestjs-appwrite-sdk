import type { IncomingMessage } from 'node:http';

/** Header names are lower-cased, as Node.js delivers them. */
export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

/** A canned error response, registered with `FakeAppwrite.fail()`. */
export interface FakeFailure {
  method?: string;
  /** Path without the `/v1` prefix. */
  path: string | RegExp;
  status: number;
  type?: string;
  message?: string;
  /** Defaults to 1. */
  times?: number;
}

/** An email the fake "sent": what its recipient would have received. */
export interface FakeEmail {
  type: 'verification' | 'recovery' | 'recoveryCode';
  to: string;
  userId: string;
  /** The code, or the secret inside the link. */
  secret: string;
  /** The link, with `userId` and `secret` in its query. Not set for a code. */
  url?: string;
}

export interface FakeAppwriteOptions {
  projectId?: string;
  apiKey?: string;
}
