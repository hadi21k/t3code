import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** Rows a query returns at most, so an unbounded read cannot flood its reader. */
const QUERY_ROW_LIMIT = 1_000;

export class FactoryQueryError extends Schema.TaggedError<FactoryQueryError>()(
  "FactoryQueryError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/** SQLite's own reason, which the SQL client wraps in a generic message. */
const reasonOf = (error: { readonly message: string; readonly cause?: unknown }) => {
  const cause = error.cause;
  return cause !== null && typeof cause === "object" && "message" in cause
    ? String(cause.message)
    : error.message;
};

/**
 * The Factory Analyst's query tool (D40): the instance's database opened read-only, so SQLite
 * itself refuses any write. The `factory_view_*` views are the record it reads.
 */
export const readOnlyDatabase = (filename: string) =>
  NodeSqliteClient.layer({ filename, readonly: true });

/**
 * Statements that only read. A read-only connection still runs `VACUUM INTO`, which writes a copy
 * of the database to any path, so anything else is refused before SQLite sees it.
 */
const READ_STATEMENT = /^\s*(?:select|with|values|explain)\b/i;

/** One statement's rows, up to the limit; `truncated` when there were more. */
export const queryReadOnly = Effect.fn("FactoryQuery.read")(function* (statement: string) {
  if (!READ_STATEMENT.test(statement)) {
    return yield* new FactoryQueryError({
      detail: "only a statement that reads (SELECT, WITH, VALUES or EXPLAIN) is run",
    });
  }
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql
    .unsafe<Record<string, unknown>>(statement)
    .pipe(Effect.mapError((error) => new FactoryQueryError({ detail: reasonOf(error.reason) })));
  return {
    rows: rows.slice(0, QUERY_ROW_LIMIT),
    truncated: rows.length > QUERY_ROW_LIMIT,
  };
});
