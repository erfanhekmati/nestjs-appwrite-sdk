import { type FakeAccounts, MFA_CODE, newToken } from './accounts.js';
import {
  FakeError,
  type FakeRequest,
  type FakeResponse,
  Redirect,
  guest,
  id,
  now,
  ok,
  routeNotFound,
} from './protocol.js';
import { applyQueries, parseQueries } from './queries.js';

/** Everything under `/account`. */
export function accountRoutes(accounts: FakeAccounts, request: FakeRequest): FakeResponse {
  const { method, path, url, body, isAdmin, credential, session, user } = request;

  if (path === '/account' && method === 'POST') {
    const userId = String(body.userId);
    const email = String(body.email).toLowerCase();
    checkPassword(body.password);
    if (accounts.users.has(userId) || accounts.findByEmail(email)) {
      throw new FakeError(
        409,
        'user_already_exists',
        'A user with the same id, email, or phone already exists in this project.',
      );
    }
    const name = typeof body.name === 'string' ? body.name : '';
    const created = accounts.addUser(
      { $id: userId, email, name, emailVerification: false },
      { password: String(body.password) },
    );
    return ok(created, 201);
  }
  if (path === '/account' && method === 'GET') {
    if (!user) throw guest();
    return ok(user);
  }
  if (path === '/account/memberships' && method === 'GET') {
    if (!user) throw guest();
    const list = accounts.memberships.get(user.$id) ?? [];
    return ok({ total: list.length, memberships: applyQueries(list, parseQueries(url)) });
  }
  if (path === '/account/sessions/email' && method === 'POST') {
    const stored = accounts.findByEmail(String(body.email));
    if (!stored || stored.password === undefined || stored.password !== body.password) {
      throw new FakeError(401, 'user_invalid_credentials', 'Invalid credentials.');
    }
    return ok(accounts.newSession(stored.user.$id, 'email', isAdmin), 201);
  }
  if (path === '/account/sessions/token' && method === 'POST') {
    const userId = accounts.tokens.get(String(body.secret));
    if (!userId || userId !== body.userId) {
      throw new FakeError(401, 'user_invalid_token', 'Invalid token passed in the request.');
    }
    accounts.tokens.delete(String(body.secret));
    return ok(accounts.newSession(userId, 'token', isAdmin), 201);
  }
  if (path === '/account/sessions/anonymous' && method === 'POST') {
    const anonymous = accounts.addUser({ name: '', email: '', emailVerification: false });
    return ok(accounts.newSession(anonymous.$id, 'anonymous', isAdmin), 201);
  }
  if (path === '/account/tokens/passkey' && method === 'POST') {
    const challengeId = id();
    accounts.passkeyChallenges.add(challengeId);
    return ok(
      {
        $id: challengeId,
        $createdAt: now(),
        passkeyId: '',
        expire: new Date(Date.now() + 300 * 1000).toISOString(),
        publicKey: { challenge: id(), userVerification: 'required' },
      },
      201,
    );
  }
  if (path === '/account/tokens/passkey' && method === 'PUT') {
    // A challenge is used up even when the credential turns out to be wrong.
    if (!accounts.passkeyChallenges.delete(String(body.challengeId))) {
      throw new FakeError(401, 'user_invalid_token', 'Invalid token passed in the request.');
    }
    const credential = body.credential as { id?: unknown } | undefined;
    const userId = accounts.passkeys.get(String(credential?.id));
    if (!userId) {
      throw new FakeError(
        401,
        'user_passkey_invalid',
        'The passkey credential could not be verified. Please restart the ceremony and try again.',
      );
    }
    if (!accounts.requireUser(userId).status) {
      throw new FakeError(403, 'user_blocked', 'The current user has been blocked.');
    }
    return ok(newToken(userId, accounts.createToken(userId)), 201);
  }
  const sessionPath = /^\/account\/sessions\/([^/]+)$/.exec(path);
  if (sessionPath && method === 'GET') {
    if (!session || !user) throw guest();
    if (sessionPath[1] !== 'current' && sessionPath[1] !== session.$id) {
      throw new FakeError(404, 'user_session_not_found', 'Session not found.');
    }
    return ok(session);
  }
  if (sessionPath && method === 'DELETE') {
    if (!session || !credential) throw guest();
    if (sessionPath[1] === 'current' || sessionPath[1] === session.$id) {
      accounts.credentials.delete(credential);
    }
    return undefined;
  }
  if (path === '/account/mfa/factors' && method === 'GET') {
    if (!user) throw guest();
    return ok({
      totp: user.mfa,
      email: user.emailVerification,
      phone: user.phoneVerification,
      recoveryCode: user.mfa,
    });
  }
  if (/^\/account\/mfa\/challenges?$/.test(path) && method === 'POST') {
    if (!session || !user) throw guest();
    const challengeId = id();
    accounts.challenges.set(challengeId, session.$id);
    return ok(
      { $id: challengeId, $createdAt: now(), userId: user.$id, expire: session.expire },
      201,
    );
  }
  if (/^\/account\/mfa\/challenges?$/.test(path) && method === 'PUT') {
    if (!session) throw guest();
    const challengeId = String(body.challengeId);
    if (accounts.challenges.get(challengeId) !== session.$id || body.otp !== MFA_CODE) {
      throw new FakeError(401, 'user_invalid_token', 'Invalid token passed in the request.');
    }
    accounts.challenges.delete(challengeId);
    session.factors = [...session.factors, 'totp'];
    session.mfaUpdatedAt = now();
    return ok(session);
  }
  const recovery = /^\/account\/recovery(\/otp)?$/.exec(path);
  if (recovery) {
    const type = recovery[1] ? 'recoveryCode' : 'recovery';
    if (method === 'POST') {
      const email = String(body.email).toLowerCase();
      const found = accounts.findByEmail(email)?.user;
      // Like Appwrite 2.7, an unknown or blocked address is answered too, with a made-up user ID.
      const recipient = found?.status ? found : undefined;
      return ok(accounts.sendEmail(type, recipient, isAdmin, body.url), 201);
    }
    if (method === 'PUT') {
      // Appwrite checks the parameters before it looks for the user.
      const password = checkPassword(body.password);
      const target = accounts.requireUserOr404(String(body.userId));
      const token = accounts.redeem(type, target.$id, body.secret);
      accounts.users.get(target.$id)!.password = password;
      target.emailVerification = true;
      for (const [key, stored] of accounts.credentials) {
        if (stored.session.userId === target.$id) accounts.credentials.delete(key);
      }
      return ok(token);
    }
  }
  if (path === '/account/verifications/email' && method === 'POST') {
    if (!user) throw guest();
    if (user.emailVerification) {
      throw new FakeError(409, 'user_email_already_verified', 'User email is already verified');
    }
    return ok(accounts.sendEmail('verification', user, isAdmin, body.url), 201);
  }
  if (path === '/account/verifications/email' && method === 'PUT') {
    const target = accounts.requireUserOr404(String(body.userId));
    const token = accounts.redeem('verification', target.$id, body.secret);
    target.emailVerification = true;
    return ok(token);
  }
  const oauth = /^\/account\/tokens\/oauth2\/([^/]+)$/.exec(path);
  if (oauth && method === 'GET') {
    const location = new URL(`https://oauth.fake/${oauth[1]}`);
    for (const key of ['success', 'failure', 'state']) {
      const value = url.searchParams.get(key);
      if (value) location.searchParams.set(key, value);
    }
    for (const [key, value] of url.searchParams) {
      if (/^scopes\[\d+\]$/.test(key)) location.searchParams.append('scope', value);
    }
    return new Redirect(location.toString());
  }

  throw routeNotFound();
}

/** Appwrite's rule for a new password. */
function checkPassword(value: unknown): string {
  const password = String(value);
  if (password.length < 8 || password.length > 256) {
    throw new FakeError(
      400,
      'general_argument_invalid',
      'Invalid `password` param: Password must be between 8 and 256 characters long.',
    );
  }
  return password;
}
