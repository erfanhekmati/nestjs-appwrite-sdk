import type { Models } from 'node-appwrite';

const EPOCH = '2026-01-01T00:00:00.000+00:00';

/** A fully populated `Models.User`. */
export function createMockUser<Preferences extends Models.Preferences = Models.DefaultPreferences>(
  overrides: Partial<Models.User<Preferences>> = {},
): Models.User<Preferences> {
  return {
    $id: 'test-user',
    $createdAt: EPOCH,
    $updatedAt: EPOCH,
    name: 'Test User',
    registration: EPOCH,
    status: true,
    labels: [],
    passwordUpdate: EPOCH,
    email: 'test-user@example.com',
    phone: '',
    emailVerification: true,
    phoneVerification: false,
    mfa: false,
    prefs: {} as Preferences,
    targets: [],
    accessedAt: EPOCH,
    ...overrides,
  };
}

/** A fully populated, confirmed `Models.Membership`. */
export function createMockMembership(
  overrides: Partial<Models.Membership> = {},
): Models.Membership {
  return {
    $id: 'test-membership',
    $createdAt: EPOCH,
    $updatedAt: EPOCH,
    userId: 'test-user',
    userName: 'Test User',
    userEmail: 'test-user@example.com',
    userPhone: '',
    teamId: 'test-team',
    teamName: 'Test Team',
    invited: EPOCH,
    joined: EPOCH,
    confirm: true,
    mfa: false,
    userAccessedAt: EPOCH,
    roles: [],
    ...overrides,
  };
}
