import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import type { OutboundAttempt, OutboundKind } from "./outboundProxy.ts";

export interface OutboundRow {
  readonly runId: string;
  readonly stage: string;
  readonly kind: OutboundKind;
  readonly host: string;
  readonly port: number;
  readonly firstAt: string;
  readonly lastAt: string;
  readonly count: number;
  readonly blocked: number;
}

/** The outbound log (D49): each address a task reached, per run and stage. */
export class FactoryOutbound extends Context.Service<
  FactoryOutbound,
  {
    readonly record: (attempt: OutboundAttempt, at: string) => Effect.Effect<void>;
    readonly forTask: (taskId: string) => Effect.Effect<ReadonlyArray<OutboundRow>>;
  }
>()("t3/factory/containers/FactoryOutbound") {}

export const layer = Layer.effect(
  FactoryOutbound,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // A log line lost to a busy database must never fail the connection it describes.
    const record = Effect.fn("FactoryOutbound.record")(function* (
      attempt: OutboundAttempt,
      at: string,
    ) {
      yield* sql`
        INSERT INTO factory_outbound
          (task_id, run_id, stage, kind, host, port, first_at, last_at, count, blocked)
        VALUES (${attempt.taskId}, ${attempt.runId}, ${attempt.stage}, ${attempt.kind},
                ${attempt.host}, ${attempt.port}, ${at}, ${at}, 1, ${attempt.blocked ? 1 : 0})
        ON CONFLICT (task_id, run_id, stage, kind, host, port) DO UPDATE SET
          last_at = excluded.last_at,
          count = count + 1,
          blocked = blocked + excluded.blocked
      `.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("factory.outbound.record-failed", { cause }),
        ),
      );
    });
    const forTask = Effect.fn("FactoryOutbound.forTask")(function* (taskId: string) {
      const rows = yield* sql<{
        readonly run_id: string;
        readonly stage: string;
        readonly kind: OutboundKind;
        readonly host: string;
        readonly port: number;
        readonly first_at: string;
        readonly last_at: string;
        readonly count: number;
        readonly blocked: number;
      }>`
        SELECT run_id, stage, kind, host, port, first_at, last_at, count, blocked
        FROM factory_outbound WHERE task_id = ${taskId}
        ORDER BY first_at, host, port
      `.pipe(Effect.orElseSucceed(() => []));
      return rows.map((row): OutboundRow => ({
        runId: row.run_id,
        stage: row.stage,
        kind: row.kind,
        host: row.host,
        port: row.port,
        firstAt: row.first_at,
        lastAt: row.last_at,
        count: row.count,
        blocked: row.blocked,
      }));
    });
    return FactoryOutbound.of({ record, forTask });
  }),
);
