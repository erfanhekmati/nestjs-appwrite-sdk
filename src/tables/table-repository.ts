import { type Client, ID, type Models, Query, TablesDB } from 'node-appwrite';
import { isAppwriteException } from '../errors/appwrite-exception.utils.js';
import { type ListAllOptions, type PaginateOptions, listAll, paginate } from '../pagination.js';

/** The columns of a row, without Appwrite's `$` fields. */
export type RowData<Row extends Models.Row> = Row extends Models.DefaultRow
  ? Record<string, unknown>
  : Omit<Row, keyof Models.Row>;

export interface RowReadOptions {
  queries?: string[];
  transactionId?: string;
}

export interface RowWriteOptions {
  /** Row permissions, for example from `ownerPermissions(userId)`. */
  permissions?: string[];
  transactionId?: string;
}

export interface RowCreateOptions extends RowWriteOptions {
  /** Row ID. Defaults to `ID.unique()`. */
  rowId?: string;
}

/**
 * One table, with typed rows. Pass the row type from `appwrite types` or your own:
 *
 * ```ts
 * type Note = Models.Row & { title: string; done: boolean };
 * constructor(@InjectTable('main', 'notes') private readonly notes: TableRepository<Note>) {}
 * ```
 *
 * A repository from `@InjectTable()` uses the connection's API key. Use
 * `asUser(client)` or `@UserTable()` to act with a user's permissions.
 */
export class TableRepository<Row extends Models.Row = Models.DefaultRow> {
  constructor(
    readonly tables: TablesDB,
    readonly databaseId: string,
    readonly tableId: string,
    /** Transaction every call joins unless it names its own. */
    readonly transactionId?: string,
  ) {}

  /** The same table, acting as the user (or key) of another client. */
  asUser(client: Client): TableRepository<Row> {
    return new TableRepository<Row>(
      new TablesDB(client),
      this.databaseId,
      this.tableId,
      this.transactionId,
    );
  }

  /** The same table, with every call inside a transaction. */
  inTransaction(transactionId: string): TableRepository<Row> {
    return new TableRepository<Row>(this.tables, this.databaseId, this.tableId, transactionId);
  }

  /**
   * @throws AppwriteException `404 row_not_found` when it does not exist
   */
  get(rowId: string, options: RowReadOptions = {}): Promise<Row> {
    return this.tables.getRow<Row>({
      ...this.where(),
      rowId,
      queries: options.queries,
      transactionId: options.transactionId ?? this.transactionId,
    });
  }

  /** Like `get()`, but `null` when the row does not exist. */
  async find(rowId: string, options: RowReadOptions = {}): Promise<Row | null> {
    try {
      return await this.get(rowId, options);
    } catch (error) {
      if (isAppwriteException(error) && error.code === 404) return null;
      throw error;
    }
  }

  /** The first row that matches, or `null`. */
  async findFirst(queries: string[] = []): Promise<Row | null> {
    const page = await this.list([...queries, Query.limit(1)], { total: false });
    return page.rows[0] ?? null;
  }

  list(
    queries: string[] = [],
    options: { total?: boolean; transactionId?: string } = {},
  ): Promise<Models.RowList<Row>> {
    return this.tables.listRows<Row>({
      ...this.where(),
      queries,
      total: options.total,
      transactionId: options.transactionId ?? this.transactionId,
    });
  }

  /** Every matching row, page by page. See `paginate()`. */
  paginate(
    queries: string[] = [],
    options?: PaginateOptions,
  ): AsyncGenerator<Row, void, undefined> {
    return paginate((paging) => this.list([...queries, ...paging], { total: false }), options);
  }

  /** Every matching row in one array. See `listAll()`. */
  listAll(queries: string[] = [], options?: ListAllOptions): Promise<Row[]> {
    return listAll((paging) => this.list([...queries, ...paging], { total: false }), options);
  }

  create(data: RowData<Row>, options: RowCreateOptions = {}): Promise<Row> {
    return this.tables.createRow<Row>({
      ...this.where(),
      rowId: options.rowId ?? ID.unique(),
      data: data as never,
      permissions: options.permissions,
      transactionId: options.transactionId ?? this.transactionId,
    });
  }

  update(rowId: string, data: Partial<RowData<Row>>, options: RowWriteOptions = {}): Promise<Row> {
    return this.tables.updateRow<Row>({
      ...this.where(),
      rowId,
      data: data as never,
      permissions: options.permissions,
      transactionId: options.transactionId ?? this.transactionId,
    });
  }

  /** Creates the row, or updates it when it exists. */
  upsert(rowId: string, data: Partial<RowData<Row>>, options: RowWriteOptions = {}): Promise<Row> {
    return this.tables.upsertRow<Row>({
      ...this.where(),
      rowId,
      data: data as never,
      permissions: options.permissions,
      transactionId: options.transactionId ?? this.transactionId,
    });
  }

  async delete(rowId: string, options: { transactionId?: string } = {}): Promise<void> {
    await this.tables.deleteRow({
      ...this.where(),
      rowId,
      transactionId: options.transactionId ?? this.transactionId,
    });
  }

  private where() {
    return { databaseId: this.databaseId, tableId: this.tableId };
  }
}
