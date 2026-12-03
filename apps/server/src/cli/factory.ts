import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Argument, Command, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { queryReadOnly, readOnlyDatabase } from "../factory/record/FactoryQuery.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";

const encodeRows = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const factoryQueryCommand = Command.make("query", {
  ...authLocationFlags,
  statement: Argument.String("sql").pipe(
    Argument.withDescription(
      "One SQL statement, read-only. The factory's record is in the factory_view_* views.",
    ),
  ),
}).pipe(
  Command.withDescription(
    "Read the factory's run record with SQL. The database is opened read-only, so a write is refused.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, {
        quietLogs: true,
        // A read creates nothing, not even the state folders of a home that has none.
        prepareDirectories: false,
      });
      const result = yield* queryReadOnly(flags.statement).pipe(
        Effect.provide(readOnlyDatabase(config.dbPath)),
        Effect.mapError(
          (cause) =>
            new CliError.UserError({ cause, userMessage: `Query refused: ${cause.message}` }),
        ),
      );
      yield* Console.log(encodeRows(result.rows));
      if (result.truncated)
        yield* Console.error(`Only the first ${result.rows.length} rows are shown.`);
    }),
  ),
);

export const factoryCommand = Command.make("factory").pipe(
  Command.withDescription("Read the Software Factory's record on this machine."),
  Command.withSubcommands([factoryQueryCommand]),
);
