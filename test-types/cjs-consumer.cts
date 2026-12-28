/**
 * Type-checked, never run: a CommonJS application passing its own node-appwrite classes and
 * objects to the package, and taking them back. Needs `npm run build` first.
 */
import {
  AppwriteClientFactory,
  AppwriteModule,
  AppwriteSession,
  InjectAppwrite,
  TableRepository,
  uploadFile,
  withTransaction,
} from 'nestjs-appwrite-sdk';
import { AppwriteHealthModule } from 'nestjs-appwrite-sdk/health';
import { RedisLimitStore } from 'nestjs-appwrite-sdk/redis';
import { AppwriteTestingModule, OfflineClient } from 'nestjs-appwrite-sdk/testing';
import { Account, type Client, type Models, Storage, TablesDB, Users } from 'node-appwrite';

type Note = Models.Row & { title: string };

export const modules = [
  AppwriteModule.forFeature([Users, TablesDB]),
  AppwriteHealthModule,
  AppwriteTestingModule.forRoot(),
];

export class Consumer {
  constructor(@InjectAppwrite(Users) readonly users: Users) {}

  handler(@AppwriteSession(Account) account: Account) {
    return account.get();
  }

  // What the package returns is the application's own type.
  clients(factory: AppwriteClientFactory): [Client, Account] {
    return [factory.createClient(), new Account(factory.createAdminClient())];
  }

  async data(tables: TablesDB, client: Client): Promise<Note> {
    const notes = new TableRepository<Note>(tables, 'main', 'notes').asUser(client);
    const sdk: TablesDB = notes.tables;
    await withTransaction(sdk, async (tx) => tx.use(notes).delete('old'));
    return withTransaction(notes, async (tx) => tx.use(notes).get('new'));
  }

  upload(storage: Storage) {
    return uploadFile(storage, 'bucket', { buffer: Buffer.from(''), originalname: 'a.txt' });
  }

  offline(): Client {
    return new OfflineClient();
  }

  store() {
    return new RedisLimitStore(async () => []);
  }
}
