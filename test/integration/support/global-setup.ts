/** Prepares the throwaway project: platform, tables and bucket. Safe to run again. */
import { Client, Permission, Project, Role, Storage, TablesDB } from 'node-appwrite';
import { BUCKET, DATABASE, env } from './env.js';

const ignoreExisting = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if ((error as { code?: number }).code !== 409) throw error;
  }
};

export default async function setup() {
  const client = new Client()
    .setEndpoint(env.endpoint)
    .setProject(env.projectId)
    .setKey(env.apiKey);
  const project = new Project(client);
  const tables = new TablesDB(client);
  const storage = new Storage(client);

  // The links in emails and the OAuth2 callback point at localhost.
  await ignoreExisting(
    project.createWebPlatform({ platformId: 'localhost', name: 'Local', hostname: 'localhost' }),
  );

  await ignoreExisting(tables.create({ databaseId: DATABASE, name: 'SDK integration tests' }));

  type Target = { databaseId: string; tableId: string };

  const table = async (tableId: string, columns: ((target: Target) => Promise<unknown>)[]) => {
    const target = { databaseId: DATABASE, tableId };
    await ignoreExisting(
      tables.createTable({
        ...target,
        name: tableId,
        permissions: [Permission.create(Role.users())],
        rowSecurity: true,
      }),
    );
    for (const column of columns) await ignoreExisting(column(target));
    for (let attempt = 0; attempt < 90; attempt++) {
      const { columns: list } = await tables.listColumns(target);
      if (list.every((c) => (c as { status: string }).status === 'available')) return;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(`columns of ${tableId} never became available`);
  };

  // The notes table is the README's schema example.
  await table('notes', [
    (target) => tables.createVarcharColumn({ ...target, key: 'title', size: 255, required: true }),
    (target) =>
      tables.createBooleanColumn({ ...target, key: 'done', required: false, xdefault: false }),
  ]);
  await table('wallets', [
    (target) => tables.createIntegerColumn({ ...target, key: 'balance', required: true }),
  ]);

  await ignoreExisting(
    storage.createBucket({
      bucketId: BUCKET,
      name: 'SDK integration tests',
      permissions: [Permission.create(Role.users())],
      fileSecurity: true,
    }),
  );
}
