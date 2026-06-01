/**
 * The minimal database surface the PostgreSQL adapters need — a single
 * parameterised `query` method. Injecting this (rather than importing `pg`
 * directly) keeps the adapters' SQL-building + row-mapping logic headless and
 * unit-testable with a fake, exactly like the injected `fetch` in the z.ai client.
 *
 * A real `pg.Pool` / `pg.PoolClient` satisfies this structurally — at the live
 * call site wrap it as `{ query: (text, params) => pool.query(text, params) }`
 * (node-postgres returns `{ rows }`). `pg` itself lives OUTSIDE the barrel and is
 * only imported by the live integration test / a deployment's wiring, never by the
 * pure brains.
 */
export interface Queryable {
  /**
   * Run a parameterised SQL statement. `$1`, `$2`, … placeholders bind to
   * `params` in order. Returns the result rows (node-postgres auto-parses
   * `jsonb` columns into JS values).
   */
  query<R = Record<string, unknown>>(
    text: string,
    params?: ReadonlyArray<unknown>,
  ): Promise<{ rows: R[] }>;
}

/**
 * Validate a SQL identifier (table name) before interpolating it into a
 * statement. Table names can't be bound parameters, so the adapters inline them;
 * this gate ensures only a plain `[A-Za-z_][A-Za-z0-9_]*` identifier (optionally
 * schema-qualified) is ever interpolated, never attacker-controlled text. Callers
 * pass a fixed, config-controlled table name — this is defence-in-depth.
 */
export function assertSafeIdentifier(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(name)) {
    throw new Error(`unsafe SQL identifier: ${JSON.stringify(name)}`);
  }
  return name;
}
