/**
 * Runs each account flow once against a real Appwrite server, using the built
 * package, and writes `appwrite-check-<version>.md` where you run it.
 *
 * Run it on the oldest and newest supported servers, 2.7.0 and 2.7.4. Use a
 * throwaway project: it creates users, sends email and deletes the users it made.
 * Setup and variables are in `.env.example`.
 *
 *   npm run build
 *   node --env-file=.env.verify scripts/verify-appwrite.mjs
 *
 * The report holds check names, results and Appwrite error types. It holds no
 * keys, secrets, addresses or user IDs.
 *
 * Every check has passed on Appwrite 2.7.4, the software passkey included. It
 * hasn't been run on 2.7.0.
 */
import 'reflect-metadata';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { NestFactory } from '@nestjs/core';
import { Account, ID, Users } from 'node-appwrite';
import {
  AppwriteAuthService,
  AppwriteClientFactory,
  AppwriteModule,
  AppwriteSessionService,
} from '../dist/index.js';

const SKIPPED = Symbol('skipped');

/**
 * @param options module options, as for `AppwriteModule.forRoot()`
 * @param email an inbox you can read; `+tags` are added to it
 * @param appUrl a platform of the project, for the links in the emails
 * @param passkeyOrigin the origin the passkey checks pretend to be a page on
 * @param ask returns what arrived by email, or '' to skip the check
 */
export async function verify({ options, email, appUrl, passkeyOrigin, ask, log = console.log }) {
  const app = await NestFactory.createApplicationContext(AppwriteModule.forRoot(options), {
    logger: false,
  });
  const sessions = app.get(AppwriteSessionService);
  const auth = app.get(AppwriteAuthService);
  const clients = app.get(AppwriteClientFactory);
  const users = new Users(clients.createAdminClient());

  const run = randomBytes(3).toString('hex');
  const [name, domain] = email.split('@');
  const address = (tag) => `${name}+nestjs-${run}-${tag}@${domain}`.toLowerCase();
  const password = () => `Aa1!-${randomBytes(12).toString('hex')}`;
  const created = new Set();
  const results = [];

  async function check(title, body) {
    log(`\n• ${title}`);
    let result;
    try {
      const note = await body();
      result =
        note === SKIPPED
          ? { title, outcome: 'skipped', note: '' }
          : { title, outcome: 'pass', note: note ?? '' };
    } catch (error) {
      result = { title, outcome: 'FAIL', note: describe(error) };
    }
    log(`  ${result.outcome}${result.note ? `: ${result.note}` : ''}`);
    results.push(result);
  }

  /** Cookies and headers of one browser on the same origin as the server. */
  function browser(origin) {
    const cookies = new Map();
    return {
      request: (method = 'POST') => ({
        method,
        ip: '127.0.0.1',
        headers: {
          cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '),
          ...(origin ? { origin, 'sec-fetch-site': 'same-origin' } : {}),
        },
      }),
      response: {
        append(_header, line) {
          const [pair] = line.split(';');
          const at = pair.indexOf('=');
          if (/Max-Age=0/.test(line)) cookies.delete(pair.slice(0, at));
          else cookies.set(pair.slice(0, at), pair.slice(at + 1));
        },
      },
    };
  }

  const whoIs = (client) => auth.authenticate(client.request('GET'));

  async function register(tag) {
    const client = browser();
    const account = { email: address(tag), password: password(), name: 'Flow check' };
    const session = await sessions.signUp(client.request(), account, client.response);
    created.add(session.userId);
    return { ...account, userId: session.userId, session, client };
  }

  async function signIn(account) {
    const client = browser();
    await sessions.signInWithPassword(client.request(), account, client.response);
    return client;
  }

  let main;
  await check('sign-up creates an account and sets a session cookie', async () => {
    main = await register('main');
    expect(main.session.secret === '', 'the session secret was returned');
    const signedIn = await whoIs(main.client);
    expect(signedIn.user.email === main.email, 'the cookie does not sign the new user in');
  });
  if (!main) {
    await app.close();
    return results;
  }

  await check('sign-up refuses a taken email', () =>
    refused(sessions.signUp(browser().request(), main), 'user_already_exists'),
  );
  await check('a wrong password is refused', () =>
    refused(
      sessions.signInWithPassword(browser().request(), { ...main, password: password() }),
      'user_invalid_credentials',
    ),
  );
  await check('sign-out ends the session', async () => {
    const client = await signIn(main);
    const before = client.request('GET');
    await sessions.signOut(client.request(), client.response);
    await refused(auth.authenticate(before), 401);
  });
  await check('guest sign-in creates an anonymous session', async () => {
    const client = browser();
    const session = await sessions.signInAsGuest(client.request(), client.response);
    created.add(session.userId);
    expect(session.provider === 'anonymous', `the provider is ${session.provider}`);
  });
  await check('a one-time token signs in', async () => {
    const token = await users.createToken({ userId: main.userId });
    const client = browser();
    await sessions.signInWithToken(client.request(), token, client.response);
    await whoIs(client);
  });

  await check('email verification', async () => {
    await sessions.sendEmailVerification(main.client.request(), { url: `${appUrl}/verify` });
    const link = await ask(`Paste the verification link sent to ${main.email}`);
    if (!link) return SKIPPED;
    const { userId, secret } = fromLink(link);
    // Changed rather than lengthened: the secret is already as long as Appwrite accepts.
    const wrong = secret.slice(0, -1) + (secret.endsWith('0') ? '1' : '0');
    await refused(
      sessions.completeEmailVerification(browser().request(), { userId, secret: wrong }),
      'user_invalid_token',
    );
    await sessions.completeEmailVerification(browser().request(), { userId, secret });
    expect((await whoIs(main.client)).user.emailVerification, 'the address is still unverified');
  });

  await check('recovery by link answers an unknown address quietly', async () => {
    await sessions.sendRecoveryLink(browser().request(), {
      email: address('nobody'),
      url: `${appUrl}/reset`,
    });
  });
  await check('recovery by link resets the password and ends sessions', async () => {
    const old = await signIn(main);
    await sessions.sendRecoveryLink(browser().request(), {
      email: main.email,
      url: `${appUrl}/reset`,
    });
    const link = await ask(`Paste the password reset link sent to ${main.email}`);
    if (!link) return SKIPPED;
    const next = password();
    await sessions.completeRecovery(browser().request(), { ...fromLink(link), password: next });
    main.password = next;
    await refused(whoIs(old), 401);
    await signIn(main);
  });

  const completeCode = (address_, code, next) =>
    sessions.completeRecoveryWithCode(browser().request(), {
      email: address_,
      code,
      password: next,
    });
  await check('a refused new password looks the same for an unknown address', async () => {
    const known = await errorOf(completeCode(main.email, '000000', 'short'));
    const unknown = await errorOf(completeCode(address('nobody'), '000000', 'short'));
    expect(same(known, unknown), `${describe(known)} / ${describe(unknown)}`);
    return describe(known);
  });
  await check('a wrong code looks the same for an unknown address', async () => {
    const known = await errorOf(completeCode(main.email, '000000', password()));
    const unknown = await errorOf(completeCode(address('nobody'), '000000', password()));
    expect(same(known, unknown), `${describe(known)} / ${describe(unknown)}`);
    return describe(known);
  });
  await check('Appwrite answers user_not_found for a made-up user ID', () =>
    refused(
      new Account(clients.createClient()).updateRecoveryOTP({
        userId: ID.unique(),
        secret: '000000',
        password: password(),
      }),
      'user_not_found',
    ),
  );
  await check('recovery by code resets the password', async () => {
    await sessions.sendRecoveryCode(browser().request(), main.email);
    const code = await ask(`Paste the password reset code sent to ${main.email}`);
    if (!code) return SKIPPED;
    const next = password();
    await completeCode(main.email, code, next);
    main.password = next;
    await signIn(main);
  });

  await check('Appwrite limits code checks alike for real and made-up user IDs', async () => {
    const real = (await register('limit')).userId;
    const firstRefusal = async (userId) => {
      for (let attempt = 1; attempt <= 15; attempt++) {
        const error = await errorOf(
          new Account(clients.createClient()).updateRecoveryOTP({
            userId,
            secret: '000000',
            password: password(),
          }),
        );
        if (error.code === 429) return attempt;
      }
      return 'never';
    };
    const [known, madeUp] = [await firstRefusal(real), await firstRefusal(ID.unique())];
    const note = `429 from attempt ${known} (real), ${madeUp} (made up)`;
    expect(known !== 'never' && known === madeUp, note);
    return note;
  });
  await check('Appwrite does not limit password sign-ins made with the API key', async () => {
    for (let attempt = 1; attempt <= 15; attempt++) {
      const error = await errorOf(
        new Account(clients.createAdminClient()).createEmailPasswordSession({
          email: main.email,
          password: password(),
        }),
      );
      expect(error.code !== 429, `429 at attempt ${attempt}`);
    }
  });

  const authenticator = softwareAuthenticator(passkeyOrigin);
  await check('a passkey can be registered (software authenticator)', async () => {
    const client = await signIn(main);
    const signedIn = await whoIs(client);
    signedIn.client.addHeader('Origin', passkeyOrigin);
    const account = new Account(signedIn.client);
    const challenge = await account.createPasskey({ passkeyId: ID.unique(), name: 'Flow check' });
    await account.updatePasskeyVerification({
      passkeyId: challenge.passkeyId,
      credential: authenticator.register(challenge.publicKey),
    });
  });
  await check('a passkey signs in, and its challenge works once', async () => {
    const client = browser(passkeyOrigin);
    const { publicKey } = await sessions.startPasskeySignIn(client.request(), client.response);
    const finish = client.request();
    const credential = authenticator.signIn(publicKey);
    const session = await sessions.completePasskeySignIn(finish, { credential }, client.response);
    expect(session.userId === main.userId, 'it signed in someone else');
    await refused(
      sessions.completePasskeySignIn(finish, { credential }, browser().response),
      'user_invalid_token',
    );
    return `provider ${session.provider}`;
  });

  await check('the users made by this run are deleted', async () => {
    for (const userId of created) await users.delete({ userId });
    return `${created.size} deleted`;
  });

  await app.close();
  return results;
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function describe(error) {
  if (error?.type) return `${error.code} ${error.type}`;
  if (typeof error?.getStatus === 'function') return `${error.getStatus()} ${error.message}`;
  return String(error?.message ?? error);
}

const same = (a, b) => a.code === b.code && a.type === b.type && a.message === b.message;

async function errorOf(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('it succeeded, but should have been refused');
}

/** Expects a refusal with this Appwrite error type, or this HTTP status. */
async function refused(promise, expected) {
  const error = await errorOf(promise);
  const actual = typeof expected === 'number' ? error.getStatus?.() : error.type;
  expect(actual === expected, `expected ${expected}, got ${describe(error)}`);
  return describe(error);
}

function fromLink(link) {
  const query = new URL(link.trim()).searchParams;
  const userId = query.get('userId');
  const secret = query.get('secret');
  expect(userId && secret, 'the link has no userId and secret');
  return { userId, secret };
}

/** One passkey held in memory, answering as a browser's `credential.toJSON()` would. */
function softwareAuthenticator(origin) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const credentialId = randomBytes(32);
  let userHandle;
  let counter = 0;

  const base64 = (bytes) => Buffer.from(bytes).toString('base64url');
  const sha256 = (bytes) => createHash('sha256').update(bytes).digest();
  const uint = (value, size) => {
    const bytes = Buffer.alloc(size);
    bytes.writeUIntBE(value, 0, size);
    return bytes;
  };
  const clientData = (type, challenge) =>
    Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const envelope = (response) => ({
    id: base64(credentialId),
    rawId: base64(credentialId),
    type: 'public-key',
    clientExtensionResults: {},
    response,
  });

  return {
    register(options) {
      userHandle = options.user.id;
      // The public key as COSE: EC2, ES256, P-256, x, y.
      const coseKey = cbor(
        new Map([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, Buffer.from(x, 'base64url')],
          [-3, Buffer.from(y, 'base64url')],
        ]),
      );
      const authData = Buffer.concat([
        sha256(options.rp.id),
        uint(0x45, 1), // user present, user verified, credential included
        uint(counter, 4),
        Buffer.alloc(16),
        uint(credentialId.length, 2),
        credentialId,
        coseKey,
      ]);
      return envelope({
        clientDataJSON: base64(clientData('webauthn.create', options.challenge)),
        attestationObject: base64(
          cbor(
            new Map([
              ['fmt', 'none'],
              ['attStmt', new Map()],
              ['authData', authData],
            ]),
          ),
        ),
        transports: ['internal'],
      });
    },
    signIn(options) {
      expect(userHandle, 'no passkey was registered');
      counter++;
      const authData = Buffer.concat([
        sha256(options.rpId),
        uint(0x05, 1), // user present and verified
        uint(counter, 4),
      ]);
      const data = clientData('webauthn.get', options.challenge);
      return envelope({
        clientDataJSON: base64(data),
        authenticatorData: base64(authData),
        signature: base64(sign('sha256', Buffer.concat([authData, sha256(data)]), privateKey)),
        userHandle,
      });
    },
  };
}

/** Just enough CBOR for a passkey: integers, bytes, text and maps. */
function cbor(value) {
  const head = (major, length) => {
    if (length < 24) return Buffer.from([(major << 5) | length]);
    if (length < 256) return Buffer.from([(major << 5) | 24, length]);
    return Buffer.from([(major << 5) | 25, length >> 8, length & 0xff]);
  };
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === 'string') {
    return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  }
  const entries = [...value].flatMap(([key, item]) => [cbor(key), cbor(item)]);
  return Buffer.concat([head(5, value.size), ...entries]);
}

async function serverVersion(endpoint, projectId) {
  try {
    const response = await fetch(`${endpoint}/health/version`, {
      headers: { 'x-appwrite-project': projectId },
    });
    const { version } = await response.json();
    return version;
  } catch {
    return undefined;
  }
}

async function main() {
  const required = [
    'APPWRITE_ENDPOINT',
    'APPWRITE_PROJECT_ID',
    'APPWRITE_API_KEY',
    'APPWRITE_TEST_EMAIL',
    'APPWRITE_APP_URL',
  ];
  const missing = required.filter((key) => !process.env[key]);
  if (missing.length) {
    console.error(`Set ${missing.join(', ')}. See .env.example.`);
    process.exit(1);
  }
  const endpoint = process.env.APPWRITE_ENDPOINT.replace(/\/+$/, '');
  const projectId = process.env.APPWRITE_PROJECT_ID;
  const version =
    process.env.APPWRITE_VERSION ?? (await serverVersion(endpoint, projectId)) ?? 'unknown';
  const terminal = createInterface({ input: process.stdin, output: process.stdout });

  console.log(`Checking Appwrite ${version}. Press Enter at a prompt to skip that check.`);
  const results = await verify({
    options: { endpoint, projectId, apiKey: process.env.APPWRITE_API_KEY },
    email: process.env.APPWRITE_TEST_EMAIL,
    appUrl: process.env.APPWRITE_APP_URL.replace(/\/+$/, ''),
    passkeyOrigin: process.env.APPWRITE_PASSKEY_ORIGIN ?? 'http://localhost:3000',
    ask: async (question) => (await terminal.question(`  ${question}\n  > `)).trim(),
  });
  terminal.close();

  const count = (outcome) => results.filter((r) => r.outcome === outcome).length;
  const summary = `${count('pass')} passed, ${count('FAIL')} failed, ${count('skipped')} skipped`;
  const report = [
    `# Appwrite ${version}`,
    '',
    `Run on ${new Date().toISOString().slice(0, 10)}: ${summary}.`,
    '',
    '| Check | Result | Note |',
    '| --- | --- | --- |',
    ...results.map((r) => `| ${r.title} | ${r.outcome} | ${r.note.replaceAll('|', '/')} |`),
    '',
  ].join('\n');
  const file = `appwrite-check-${version.replace(/[^\w.-]/g, '_')}.md`;
  await writeFile(file, report);
  console.log(`\n${summary}. Report: ${file}`);
  process.exit(count('FAIL') ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
