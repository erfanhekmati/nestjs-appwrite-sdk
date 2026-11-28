import { Permission, Role } from 'node-appwrite';

/** Appwrite IDs: up to 36 of a-z, A-Z, 0-9, period, hyphen and underscore, not starting with a special character. */
const APPWRITE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,35}$/;
const ROLE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,35}$/;

function assertId(value: string, what: string): void {
  // A value such as `x")` would otherwise end up inside the permission string.
  if (typeof value !== 'string' || !APPWRITE_ID.test(value)) {
    throw new Error(`nestjs-appwrite-sdk: ${JSON.stringify(value)} is not a valid ${what}.`);
  }
}

export interface PermissionOptions {
  /** Also allow update and delete. */
  write?: boolean;
}

/** Read, update and delete for one user (or read only with `write: false`). */
export function ownerPermissions(userId: string, options: PermissionOptions = {}): string[] {
  assertId(userId, 'user ID');
  const role = Role.user(userId);
  return (options.write ?? true)
    ? [Permission.read(role), Permission.update(role), Permission.delete(role)]
    : [Permission.read(role)];
}

/**
 * Read for the members of a team, or only those with `role`. Add
 * `write: true` to also allow update and delete.
 */
export function teamPermissions(
  teamId: string,
  options: PermissionOptions & { role?: string } = {},
): string[] {
  assertId(teamId, 'team ID');
  if (options.role !== undefined && !ROLE_NAME.test(options.role)) {
    throw new Error(
      `nestjs-appwrite-sdk: ${JSON.stringify(options.role)} is not a valid team role.`,
    );
  }
  const role = Role.team(teamId, options.role);
  return options.write
    ? [Permission.read(role), Permission.update(role), Permission.delete(role)]
    : [Permission.read(role)];
}

/** Read for every signed-in user. */
export function signedInReadPermissions(): string[] {
  return [Permission.read(Role.users())];
}

/** Read for anyone, including guests. */
export function publicReadPermissions(): string[] {
  return [Permission.read(Role.any())];
}
