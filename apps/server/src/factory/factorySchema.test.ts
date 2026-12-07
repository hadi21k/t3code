import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "../persistence/Migrations.ts";
import { ensureFactorySchema } from "./factorySchema.ts";

it.effect(
  "adds its tables beside T3 Code's migrations once, and leaves T3 Code's history alone",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-schema-" });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const before = yield* sql<{ readonly id: number }>`
        SELECT max(migration_id) AS id FROM effect_sql_migrations
      `;

        assert.deepStrictEqual(yield* ensureFactorySchema(), [
          "001_Factory",
          "002_FactoryRuns",
          "003_FactoryTaskAttachments",
          "004_FactoryStoredSetup",
          "005_FactoryRunRecord",
          "006_FactoryOutbound",
          "007_FactoryAnyProject",
          "008_FactoryEvidence",
          "009_FactoryReviews",
          "010_FactoryObjectives",
          "011_FactoryBenchmarks",
        ]);
        assert.deepStrictEqual(yield* ensureFactorySchema(), []);
        const columns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('factory_tasks') WHERE name = 'attachments_json'
      `;
        assert.strictEqual(columns.length, 1);

        const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'factory_%' ORDER BY name
      `;
        assert.deepStrictEqual(
          tables.map((table) => table.name),
          [
            "factory_approvals",
            "factory_bench_attempts",
            "factory_bench_cases",
            "factory_bench_runs",
            "factory_bench_settings",
            "factory_check_runs",
            "factory_command_receipts",
            "factory_definition_files",
            "factory_definition_versions",
            "factory_evidence",
            "factory_findings",
            "factory_knowledge",
            "factory_objective_events",
            "factory_objectives",
            "factory_outbound",
            "factory_projects",
            "factory_reviews",
            "factory_schema_migrations",
            "factory_setup_versions",
            "factory_stage_results",
            "factory_stage_runs",
            "factory_starters",
            "factory_task_events",
            "factory_tasks",
            "factory_tool_calls",
            "factory_waits",
          ],
        );
        const after = yield* sql<{ readonly id: number }>`
        SELECT max(migration_id) AS id FROM effect_sql_migrations
      `;
        assert.strictEqual(after[0]?.id, before[0]?.id);
        assert.strictEqual(before[0]?.id, Math.max(...migrationManifest.map(([id]) => id)));
      }).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") })),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
