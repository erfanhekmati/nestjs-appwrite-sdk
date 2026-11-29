import { Permission, Role } from 'node-appwrite';

/** Appwrite's ID format. */
const APPWRITE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,35}$/;
const ROLE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,35}$/;

export function isAppwriteId(value: unknown): value is string {
  return typeof value === 'string' && APPWRITE_ID.test(value);
}

function assertId(value: string, what: string): void {
  // Rejects input like `x"), read("any` that would inject extra roles.
  if (!isAppwriteId(value)) {
    throw new Error(`nestjs-appwrite-sdk: ${JSON.stringify(value)} is not a valid ${what}.`);
  }
}

export interface PermissionOptions {
  /** Also grant update and delete. */
  write?: boolean;
}

/** Read, update and delete for one user. `write` defaults to `true`. */
export function ownerPermissions(userId: string, options: PermissionOptions = {}): string[] {
  assertId(userId, 'user ID');
  const role = Role.user(userId);
  return (options.write ?? true)
    ? [Permission.read(role), Permission.update(role), Permission.delete(role)]
    : [Permission.read(role)];
}

/** Read for team members, optionally only `role`. `write` defaults to `false`. */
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

export function signedInReadPermissions(): string[] {
  return [Permission.read(Role.users())];
}

/** Includes guests. */
export function publicReadPermissions(): string[] {
  return [Permission.read(Role.any())];
}
