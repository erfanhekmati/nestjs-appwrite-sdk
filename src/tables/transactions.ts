import { Logger } from '@nestjs/common';
import type { Models, TablesDB } from 'node-appwrite';
import type { TableRepository } from './table-repository.js';

export interface TransactionScope {
  /** Pass as `transactionId` to SDK calls made directly. */
  readonly id: string;
  /** Binds a repository to this transaction. */
  use<Row extends Models.Row>(repository: TableRepository<Row>): TableRepository<Row>;
}

export interface TransactionOptions {
  /** Seconds before Appwrite expires the transaction. */
  ttl?: number;
}

const logger = new Logger('AppwriteTransactions');

/**
 * Commits when `work` resolves and rolls back when it, or the commit, throws.
 * The original error is always rethrown. Use the same client for the
 * transaction and the writes inside it.
 */
export async function withTransaction<Result>(
  tables: TablesDB | TableRepository<any>,
  work: (tx: TransactionScope) => Promise<Result>,
  options: TransactionOptions = {},
): Promise<Result> {
  const sdk = 'getRow' in tables ? tables : tables.tables;
  const transaction = await sdk.createTransaction(
    options.ttl === undefined ? {} : { ttl: options.ttl },
  );
  const scope: TransactionScope = {
    id: transaction.$id,
    use: (repository) => repository.inTransaction(transaction.$id),
  };

  let result: Result;
  try {
    result = await work(scope);
  } catch (error) {
    await rollBack(sdk, transaction.$id);
    throw error;
  }
  try {
    await sdk.updateTransaction({ transactionId: transaction.$id, commit: true });
  } catch (error) {
    await rollBack(sdk, transaction.$id);
    throw error;
  }
  return result;
}

async function rollBack(tables: TablesDB, transactionId: string): Promise<void> {
  try {
    await tables.updateTransaction({ transactionId, rollback: true });
  } catch (error) {
    // Don't mask the original error; the TTL reclaims the transaction anyway.
    logger.warn(
      `Could not roll back transaction ${transactionId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
