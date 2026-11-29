/** Appwrite's ID format. */
const APPWRITE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,35}$/;

export function isAppwriteId(value: unknown): value is string {
  return typeof value === 'string' && APPWRITE_ID.test(value);
}
