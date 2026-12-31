// The board's store: the small seam it is kept through, and the few ways the board's parts ask it for rows.

/** The timer a store can set: when to wake the board next, or null for never. */
interface Alarm {
  set(time: number | null): void;
}
/** What the board asks of whatever keeps it: a Durable Object's SQLite, or `node:sqlite` in the tests. */
export interface StorageSeam {
  /** Runs one statement here and now, and answers its rows. */
  exec(
    statement: string,
    ...values: readonly unknown[]
  ): Record<string, unknown>[];
  /** Runs `work` whole or not at all. */
  transaction<T>(work: () => T): T;
  /** None for a store that cannot wake the board: it then takes no schedules. */
  readonly alarm?: Alarm;
}

export interface Store {
  /** The rows of a statement, in the shape its columns give them. */
  rows<Row = Record<string, unknown>>(
    statement: string,
    ...values: readonly unknown[]
  ): Row[];
  first<Row = Record<string, unknown>>(
    statement: string,
    ...values: readonly unknown[]
  ): Row | undefined;
  /** The `data` column of each row, which holds a value as JSON. */
  documents<T>(statement: string, ...values: readonly unknown[]): T[];
  document<T>(statement: string, ...values: readonly unknown[]): T | null;
  meta(key: string): string | undefined;
  setMeta(key: string, value: string | number): void;
  transaction<T>(work: () => T): T;
}

export function createStore(seam: StorageSeam): Store {
  // The columns a statement selects are known where it is written, and nowhere else: each caller names their types.
  const rows = <Row>(statement: string, ...values: readonly unknown[]): Row[] =>
    seam.exec(statement, ...values) as Row[];
  const first = <Row>(
    statement: string,
    ...values: readonly unknown[]
  ): Row | undefined => rows<Row>(statement, ...values)[0];
  const documents = <T>(
    statement: string,
    ...values: readonly unknown[]
  ): T[] =>
    rows<{ data: string }>(statement, ...values).map(
      ({ data }) => JSON.parse(data) as T,
    );
  return {
    rows,
    first,
    documents,
    document: <T>(statement: string, ...values: readonly unknown[]) =>
      documents<T>(statement, ...values)[0] ?? null,
    meta: (key) =>
      first<{ value: string }>(
        "select value from board_meta where key = ?",
        key,
      )?.value,
    setMeta: (key, value) => {
      seam.exec(
        "insert into board_meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
        key,
        String(value),
      );
    },
    transaction: (work) => seam.transaction(work),
  };
}
