import { Logger } from '@nestjs/common';
import type { Models, TablesDB } from 'node-appwrite';
import type { TableRepository } from './table-repository.js';

/** The transaction `withTransaction()` hands to your function. */
export interface TransactionScope {
  /** Transaction ID, for SDK calls you make yourself: `{ transactionId: tx.id }`. */
  readonly id: string;
  /** A repository whose calls all join this transaction. */
  use<Row extends Models.Row>(repository: TableRepository<Row>): TableRepository<Row>;
}

export interface TransactionOptions {
  /** Seconds before Appwrite abandons the transaction. Appwrite's default applies when omitted. */
  ttl?: number;
}

const logger = new Logger('AppwriteTransactions');

/**
 * Runs `work` in a TablesDB transaction: commits when it resolves, rolls back
 * when it throws, and returns what it returned. Rows written through
 * `tx.use(repository)` or with `transactionId: tx.id` are applied together
 * or not at all.
 *
 * Use the same client (key or user) for the transaction and its writes.
 *
 * @example
 * await withTransaction(this.tables, async (tx) => {
 *   await tx.use(this.accounts).update(from, { balance: a - amount });
 *   await tx.use(this.accounts).update(to, { balance: b + amount });
 * });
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
    // The original error matters more; Appwrite also expires the transaction after its TTL.
    logger.warn(
      `Could not roll back transaction ${transactionId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
