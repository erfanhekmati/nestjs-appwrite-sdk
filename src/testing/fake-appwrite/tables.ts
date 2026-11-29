import { isDeepStrictEqual } from 'node:util';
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

/** An operation waiting for its transaction's commit. */
interface StagedOperation extends Operation {
  /** When it was staged: by the clock, and in writes to the fake. */
  at: string;
  revision: number;
}

interface StoredTransaction {
  transaction: Models.Transaction;
  operations: StagedOperation[];
}

type Table = Map<string, Models.Row>;

/** The TablesDB rows and transactions of a `FakeAppwrite`. */
export class FakeTables {
  private readonly tables = new Map<string, Table>();
  /** The write that last changed each row. Deciding conflicts by time would be too coarse. */
  private readonly revisions = new WeakMap<Models.Row, number>();
  private revision = 0;
  private readonly transactions = new Map<string, StoredTransaction>();
  private sequence = 0;

  /** In insertion order. With a transaction, as it would leave them. */
  rows(databaseId: string, tableId: string, transactionId?: string): Models.Row[] {
    return [...this.view(databaseId, tableId, transactionId).values()];
  }

  row(databaseId: string, tableId: string, rowId: string, transactionId?: string): Models.Row {
    const row = this.view(databaseId, tableId, transactionId).get(rowId);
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
        this.commit(stored.operations);
      } catch (error) {
        this.tables.clear();
        for (const [k, v] of snapshot) this.tables.set(k, v);
        stored.transaction.status = 'failed';
        throw error;
      }
      stored.transaction.status = 'committed';
    } else if (body.rollback) {
      stored.transaction.status = 'failed';
    }
    stored.transaction.$updatedAt = now();
    return stored.transaction;
  }

  /** Inside a transaction, stages the operation and returns the would-be row. */
  apply(operation: Operation, transactionId: string | undefined): Models.Row | undefined {
    if (!transactionId) return this.writeRow(operation);
    const stored = this.pendingTransaction(transactionId);
    const { action, databaseId, tableId, rowId } = operation;
    const existing = this.view(databaseId, tableId, transactionId).get(rowId);
    if ((action === 'update' || action === 'delete') && !existing) throw rowNotFound();

    const staged = { ...operation, at: now(), revision: this.revision };
    stored.operations.push(staged);
    stored.transaction.operations = stored.operations.length;
    if (action === 'delete') return undefined;
    // Only an update answers with the columns that were there before.
    return this.stagedRow(staged, action === 'update' ? existing : undefined);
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
    // Appwrite skips an update that changes nothing, so it conflicts with no transaction.
    if (existing && sameContent(existing, row)) return existing;
    this.revisions.set(row, ++this.revision);
    table.set(row.$id, row);
    return row;
  }

  reset(): void {
    this.tables.clear();
    this.transactions.clear();
  }

  /** Writes the operations, unless a row changed after the operation on it was staged. */
  private commit(operations: StagedOperation[]): void {
    /** Rows this transaction has written, which it can't conflict with. */
    const written = new Set<Models.Row>();
    for (const operation of operations) {
      const { action, databaseId, tableId, rowId } = operation;
      const existing = this.table(databaseId, tableId).get(rowId);
      const conflicts =
        existing &&
        (action === 'create' ||
          (!written.has(existing) && (this.revisions.get(existing) ?? 0) > operation.revision));
      if (conflicts) {
        throw new FakeError(
          409,
          'transaction_conflict',
          'The transaction has a conflict. Please check the operations and try again.',
        );
      }
      const row = this.writeRow(operation);
      if (action !== 'delete') written.add(row);
    }
  }

  /** The table as a transaction sees it: with its own writes, as long as it is pending. */
  private view(databaseId: string, tableId: string, transactionId?: string): Table {
    const table = this.table(databaseId, tableId);
    if (!transactionId) return table;
    const { transaction, operations } = this.transaction(transactionId);
    if (transaction.status !== 'pending') return table;

    const view = new Map(table);
    for (const operation of operations) {
      if (operation.databaseId !== databaseId || operation.tableId !== tableId) continue;
      const { action, rowId } = operation;
      const existing = view.get(rowId);
      if (action === 'delete') view.delete(rowId);
      // A row deleted from outside stays gone.
      else if (action !== 'update' || existing) {
        view.set(rowId, this.stagedRow(operation, action === 'create' ? undefined : existing));
      }
    }
    return view;
  }

  private table(databaseId: string, tableId: string): Table {
    const key = `${databaseId}/${tableId}`;
    let table = this.tables.get(key);
    if (!table) {
      table = new Map();
      this.tables.set(key, table);
    }
    return table;
  }

  private transaction(transactionId: string): StoredTransaction {
    const stored = this.transactions.get(transactionId);
    if (!stored) {
      throw new FakeError(
        404,
        'transaction_not_found',
        'Transaction with the requested ID could not be found.',
      );
    }
    return stored;
  }

  private pendingTransaction(transactionId: string): StoredTransaction {
    const stored = this.transaction(transactionId);
    if (stored.transaction.status !== 'pending') {
      throw new FakeError(400, 'transaction_not_ready', 'Transaction is not pending.');
    }
    return stored;
  }

  /** The row before it is committed. A new one has no sequence yet. */
  private stagedRow(operation: StagedOperation, existing: Models.Row | undefined): Models.Row {
    return this.buildRow(operation, existing, existing?.$sequence ?? '', operation.at);
  }

  private buildRow(
    operation: Operation,
    existing: Models.Row | undefined,
    sequence = existing?.$sequence ?? String(++this.sequence),
    at = now(),
  ): Models.Row {
    const {
      $id: _id,
      $sequence: _seq,
      ...data
    } = (operation.data ?? {}) as Record<string, unknown>;
    return {
      ...existing,
      ...data,
      $id: operation.rowId,
      $sequence: sequence,
      $tableId: operation.tableId,
      $databaseId: operation.databaseId,
      $createdAt: existing?.$createdAt ?? at,
      $updatedAt: at,
      $permissions: operation.permissions ?? existing?.$permissions ?? [],
    } as Models.Row;
  }
}

function sameContent(a: Models.Row, b: Models.Row): boolean {
  return isDeepStrictEqual({ ...a, $updatedAt: '' }, { ...b, $updatedAt: '' });
}

function rowNotFound(): FakeError {
  return new FakeError(404, 'row_not_found', 'Row with the requested ID could not be found.');
}
