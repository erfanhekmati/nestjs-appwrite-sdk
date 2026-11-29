import type { Models } from 'node-appwrite';
import { FakeError, id, now } from './protocol.js';

export interface Operation {
  action: 'create' | 'update' | 'upsert' | 'delete';
  databaseId: string;
  tableId: string;
  rowId: string;
  data?: Record<string, unknown>;
  permissions?: string[] | null;
}

interface StoredTransaction {
  transaction: Models.Transaction;
  operations: Operation[];
}

/** The TablesDB rows and transactions of a `FakeAppwrite`. */
export class FakeTables {
  private readonly tables = new Map<string, Map<string, Models.Row>>();
  private readonly transactions = new Map<string, StoredTransaction>();
  private sequence = 0;

  /** In insertion order. */
  rows(databaseId: string, tableId: string): Models.Row[] {
    return [...this.table(databaseId, tableId).values()];
  }

  row(databaseId: string, tableId: string, rowId: string): Models.Row {
    const row = this.table(databaseId, tableId).get(rowId);
    if (!row) throw rowNotFound();
    return row;
  }

  begin(ttl: number): Models.Transaction {
    const transaction: Models.Transaction = {
      $id: id(),
      $createdAt: now(),
      $updatedAt: now(),
      status: 'pending',
      operations: 0,
      expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
    };
    this.transactions.set(transaction.$id, { transaction, operations: [] });
    return transaction;
  }

  /** Commits or rolls back a pending transaction, as `body` asks. */
  finish(transactionId: string, body: Record<string, unknown>): Models.Transaction {
    const stored = this.pendingTransaction(transactionId);
    if (body.commit) {
      // Atomic, like Appwrite: restore the snapshot if any operation fails.
      const snapshot = new Map([...this.tables].map(([k, v]) => [k, new Map(v)]));
      try {
        for (const operation of stored.operations) this.writeRow(operation);
      } catch (error) {
        this.tables.clear();
        for (const [k, v] of snapshot) this.tables.set(k, v);
        stored.transaction.status = 'failed';
        throw error;
      }
      stored.transaction.status = 'committed';
    } else if (body.rollback) {
      stored.transaction.status = 'rolledBack';
    }
    stored.transaction.$updatedAt = now();
    return stored.transaction;
  }

  /** Inside a transaction, stages the operation and returns the would-be row. */
  apply(operation: Operation, transactionId: string | undefined): Models.Row | undefined {
    if (!transactionId) return this.writeRow(operation);
    const stored = this.pendingTransaction(transactionId);
    stored.operations.push(operation);
    stored.transaction.operations = stored.operations.length;
    const existing = this.table(operation.databaseId, operation.tableId).get(operation.rowId);
    return operation.action === 'delete' ? undefined : this.buildRow(operation, existing);
  }

  writeRow(operation: Operation): Models.Row {
    const table = this.table(operation.databaseId, operation.tableId);
    const existing = table.get(operation.rowId);
    if (operation.action === 'create' && existing) {
      throw new FakeError(409, 'row_already_exists', 'Row with the requested ID already exists.');
    }
    if ((operation.action === 'update' || operation.action === 'delete') && !existing) {
      throw rowNotFound();
    }
    if (operation.action === 'delete') {
      table.delete(operation.rowId);
      return existing!;
    }
    const row = this.buildRow(operation, existing);
    table.set(row.$id, row);
    return row;
  }

  reset(): void {
    this.tables.clear();
    this.transactions.clear();
  }

  private table(databaseId: string, tableId: string): Map<string, Models.Row> {
    const key = `${databaseId}/${tableId}`;
    let table = this.tables.get(key);
    if (!table) {
      table = new Map();
      this.tables.set(key, table);
    }
    return table;
  }

  private pendingTransaction(transactionId: string): StoredTransaction {
    const stored = this.transactions.get(transactionId);
    if (!stored) {
      throw new FakeError(
        404,
        'transaction_not_found',
        'Transaction with the requested ID could not be found.',
      );
    }
    if (stored.transaction.status !== 'pending') {
      throw new FakeError(400, 'transaction_invalid_state', 'Transaction is not pending.');
    }
    return stored;
  }

  private buildRow(operation: Operation, existing: Models.Row | undefined): Models.Row {
    const {
      $id: _id,
      $sequence: _seq,
      ...data
    } = (operation.data ?? {}) as Record<string, unknown>;
    return {
      ...existing,
      ...data,
      $id: operation.rowId,
      $sequence: existing?.$sequence ?? String(++this.sequence),
      $tableId: operation.tableId,
      $databaseId: operation.databaseId,
      $createdAt: existing?.$createdAt ?? now(),
      $updatedAt: now(),
      $permissions: operation.permissions ?? existing?.$permissions ?? [],
    } as Models.Row;
  }
}

function rowNotFound(): FakeError {
  return new FakeError(404, 'row_not_found', 'Row with the requested ID could not be found.');
}
