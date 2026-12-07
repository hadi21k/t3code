/**
 * The Planner breaks an objective into tasks (D43, D47). A run of the workflow engine, so a
 * server restart in the middle of it carries on: prepare the brief, let the Planner read the
 * repository and answer, then keep the breakdown for the owner to approve (or approve it at once
 * when the project's setup turned that checkpoint off).
 */

import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { step, workflow } from "../../workflows/workflow.ts";
import type { AgentModel } from "../../workflows/WorkflowAgents.ts";
import { agent } from "../../workflows/workflowAgent.ts";
import type { FactoryStepError } from "../run/FactoryStepPort.ts";
import { factoryDeniedToolNames } from "../run/t3ToolPolicy.ts";
import { BreakdownResult } from "./objectiveLogic.ts";

export const FACTORY_OBJECTIVE_PLAN_WORKFLOW = "factory-objective-plan";

export const ObjectivePlanPayload = Schema.Struct({
  objectiveId: Schema.String,
  projectId: Schema.String,
  attempt: Schema.Number,
});
export type ObjectivePlanPayload = typeof ObjectivePlanPayload.Type;

export interface ObjectivePlanPrepared {
  readonly brief: string;
  readonly title: string;
  readonly model: AgentModel | null;
  readonly instructions: string;
  readonly timeout: string;
}

export type ObjectivePlanOutcome =
  | { readonly result: BreakdownResult }
  | { readonly failed: string };

export class ObjectivePlanPort extends Context.Service<
  ObjectivePlanPort,
  {
    readonly prepare: (
      payload: ObjectivePlanPayload,
      runId: string,
    ) => Effect.Effect<ObjectivePlanPrepared, FactoryStepError>;
    /** Keeps the breakdown, or why there is none, while the objective still waits for this run. */
    readonly write: (
      payload: ObjectivePlanPayload,
      runId: string,
      outcome: ObjectivePlanOutcome,
    ) => Effect.Effect<void, FactoryStepError>;
    /** A run that ended without writing leaves the objective for the owner, never stuck. */
    readonly finish: (
      payload: ObjectivePlanPayload,
      end: { readonly id: string; readonly outcome: string; readonly reason: string | undefined },
    ) => Effect.Effect<void>;
  }
>()("t3/factory/objectives/objectivePlan/ObjectivePlanPort") {}

const json = <A>() => Schema.Unknown as unknown as Schema.Codec<A, A>;

/**
 * What the Planner may use here: reading the repository and the web, nothing that runs or
 * writes. ToolSearch loads deferred tools, its result tool among them.
 */
const PLANNER_TOOLS = ["Read", "Glob", "Grep", "ToolSearch", "WebSearch", "WebFetch"] as const;

export const objectivePlan = (port: ObjectivePlanPort["Service"]) =>
  workflow(
    FACTORY_OBJECTIVE_PLAN_WORKFLOW,
    {
      version: 1,
      payload: ObjectivePlanPayload,
      onEnd: (payload, end) => port.finish(payload, end),
    },
    (payload, run) =>
      Effect.gen(function* () {
        const prepared = yield* step.try(
          "prepare",
          { returns: json<ObjectivePlanPrepared>() },
          port.prepare(payload, run.id),
        );
        if (prepared.outcome === "failed") {
          return yield* step(
            "write",
            { returns: Schema.Void },
            port.write(payload, run.id, { failed: prepared.reason }),
          );
        }
        const facts = prepared.value;
        const planned = yield* agent.try("plan", {
          brief: facts.brief,
          returns: BreakdownResult,
          project: payload.projectId,
          title: `Factory: breaking down ${facts.title}`,
          ...(facts.model === null ? {} : { model: facts.model }),
          runtimeMode: "auto",
          interactionMode: "plan",
          agentProfile: {
            instructions: facts.instructions,
            tools: [...PLANNER_TOOLS],
            deniedTools: [
              ...factoryDeniedToolNames(),
              "Bash",
              "Monitor",
              "PowerShell",
              "Edit",
              "Write",
              "MultiEdit",
              "NotebookEdit",
              "ExitPlanMode",
            ],
            refuseMerges: true,
          },
          timeout: facts.timeout as Duration.Input,
        });
        yield* step(
          "write",
          { returns: Schema.Void },
          port.write(
            payload,
            run.id,
            planned.outcome === "done" ? { result: planned.value } : { failed: planned.reason },
          ),
        );
      }),
  );
