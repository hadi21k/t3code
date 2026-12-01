import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  sleep,
  step,
  stop,
  subject,
  tags,
  title,
  within,
  workflow,
} from "../../workflows/workflow.ts";
import { agent, ask } from "../../workflows/workflowAgent.ts";
import {
  AgentStageResult,
  buildBrief,
  FixerResult,
  fixerBrief,
  pullRequestBody,
  type SendBack,
} from "./brief.ts";
import {
  allowedMovesOf,
  checkMove,
  CoordinatorMove,
  type CoordinatorEvent,
  coordinatorBrief,
  REFUSALS_BEFORE_DEFAULT,
  type Situation,
} from "./coordinator.ts";
import { type FrozenDefinition, type FrozenStage, stageOf } from "./frozen.ts";
import {
  type ApprovalRecord,
  type CheckRun,
  type FactoryEventWrite,
  FactoryRunPayload,
  type FactoryStepPort,
  type PullRequestLook,
  type PullRequestOpened,
  type RunSetup,
  type StageLaunch,
  type StageRecord,
} from "./FactoryStepPort.ts";

/** One pool for the whole instance: what the run limit counts (tech-spec 8.1). */
const FACTORY_POOL = "factory";
export const FACTORY_WORKFLOW = "factory-task";

// Journaled values are plain JSON the port already shaped; the codec only carries them.
const json = <A>() => Schema.Unknown as unknown as Schema.Codec<A, A>;
const nothing = Schema.Void;
/** Fixer turns a stage gets before its spent budget stops the task (D37). */
const FIXER_ROUNDS = 2;
/** `.factory/` durations are validated as "<n> <unit>" by the loader. */
const duration = (text: string) => text as Duration.Input;

const MODE_ORDER = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const;
/** The lower of two permission modes (D25): what a stage runs with when it asked for more. */
export const lowerMode = <A extends (typeof MODE_ORDER)[number]>(asked: A, cap: A): A =>
  MODE_ORDER.indexOf(asked) <= MODE_ORDER.indexOf(cap) ? asked : cap;

interface Position {
  stage: string;
  sendBack: SendBack | null;
  readonly runs: Map<string, number>;
  readonly failures: Map<string, number>;
  readonly grants: Map<string, number>;
  readonly threads: Map<string, string>;
  readonly latest: Record<string, StageRecord>;
  worktree: string | null;
  pullRequest: PullRequestOpened | null;
  rounds: number;
  readonly seen: Array<string>;
  commandsApproved: boolean;
  /** Fixer turns per stage (D37). */
  readonly fixes: Map<string, number>;
  /** Coordinator turns so far, and how many the run may take before the owner is asked. */
  turns: number;
  turnsAllowed: number;
  /** Every stage result of the run, oldest first, for the coordinator's record. */
  readonly history: Array<StageRecord>;
  /** The owner's answers to the coordinator's questions; `answersPassed` reached a stage. */
  readonly answers: Array<{ readonly question: string; readonly answer: string }>;
  answersPassed: number;
  /** The coordinator's note for the stage it chose, with any new answers of the owner. */
  note: string | null;
}

const bump = (map: Map<string, number>, key: string) => {
  const next = (map.get(key) ?? 0) + 1;
  map.set(key, next);
  return next;
};

/**
 * The factory run. Version 3 runs a sealed instance's check commands unapproved and sends a
 * spent budget to the fixer first (D37); version 2 asks the coordinator for each next move
 * (F-13); version 1 takes the default next stage every time. Older versions stay registered for
 * runs started under them.
 */
export const factoryTask = (port: FactoryStepPort["Service"], version: 1 | 2 | 3 = 3) => {
  const coordinated = version >= 2;
  const sealedRuns = version >= 3;
  const event = (p: FactoryRunPayload, runId: string, name: string, write: FactoryEventWrite) =>
    step(name, { returns: nothing }, port.event(p, runId, name, write));

  /**
   * Asks the owner and passes only on the factory's own approval row for that asking. An answer
   * that came another way is recorded as ignored and the question is asked again (F-09).
   */
  const askOwner = Effect.fn("factory.askOwner")(function* (
    p: FactoryRunPayload,
    runId: string,
    name: string,
    question: {
      readonly title: string;
      readonly kind: "gate" | "budget" | "question" | "commands";
      readonly choices: ReadonlyArray<{ value: string; requireReason?: boolean }>;
      readonly data: Schema.Json;
      /** Who raised it: the coordinator's own questions are its (events.md 9). */
      readonly actor?: "factory" | "coordinator";
    },
  ) {
    for (let k = 0; ; k++) {
      const asking = k === 0 ? name : `${name}:r${k}`;
      yield* event(p, runId, `ev:asked:${asking}`, {
        kind:
          question.kind === "gate"
            ? "gate.asked"
            : question.kind === "budget"
              ? "budget.spent"
              : question.kind === "commands"
                ? "commands.pending"
                : "question.asked",
        actor: question.actor ?? "factory",
        data: { question: asking, text: question.title, ...(question.data as object) },
      });
      const answered = yield* ask(asking, {
        title: question.title,
        kind: question.kind,
        choices: question.choices,
        data: { ...(question.data as object), taskId: p.taskId },
      });
      const approval = yield* step(
        `check:${asking}`,
        { returns: json<ApprovalRecord | null>() },
        port.approval(runId, asking),
      );
      if (approval !== null && approval.decision !== "withdrawn") return approval;
      if (Option.isSome(answered) || approval?.decision === "withdrawn") {
        yield* event(p, runId, `ev:ignored:${asking}`, {
          kind: "approval.ignored",
          actor: "factory",
          data: { question: asking },
        });
      }
    }
  });

  const allowanceOf = (stage: FrozenStage, pos: Position) =>
    stage.retries * (1 + (pos.grants.get(stage.name) ?? 0));

  /**
   * The next stage after an event (tech-spec 6.1, 6.3): a fresh coordinator turn proposes a move,
   * code checks it, and after three refusals in a row the run takes the default. A question
   * stops the task for the owner, and the answer goes into the next turn's record.
   */
  const decide = Effect.fn("factory.decide")(function* (
    p: FactoryRunPayload,
    runId: string,
    definition: FrozenDefinition,
    setup: RunSetup,
    pos: Position,
    situation: Situation,
    happened: CoordinatorEvent,
  ) {
    const { allowed, fallback } = allowedMovesOf(definition, situation, setup.enabledGates);
    if (!coordinated || allowed.length === 0) {
      if (fallback === null) return yield* stop("no-next-stage");
      return fallback;
    }
    const refused: Array<string> = [];
    for (;;) {
      const t = ++pos.turns;
      if (t > pos.turnsAllowed) {
        yield* askOwner(p, runId, `budget:run:${t}`, {
          title: `The run reached its limit of ${pos.turnsAllowed} steps. Run paused`,
          kind: "budget",
          choices: [{ value: "retry" }],
          data: { stage: pos.stage, failures: pos.turnsAllowed },
        });
        pos.turnsAllowed += definition.maxIterations;
      }
      // Not `launch:<stage>:<n>`: a stage may be named "coordinator".
      const launch = yield* step(
        `coordinator-launch:${t}`,
        { returns: json<StageLaunch>() },
        port.launch(p, definition, definition.coordinatorAgent, setup, "coordinator"),
      );
      // A coordinator that cannot start counts as a refused move (tech-spec 6.1), so the
      // default next stage still comes after three.
      const proposed =
        launch.blocked !== null
          ? { outcome: "failed" as const, reason: launch.blocked, thread: undefined }
          : yield* within(
              FACTORY_POOL,
              { limit: setup.poolSize },
              agent.try(`coordinator:${t}`, {
                brief: coordinatorBrief({
                  definition,
                  setup,
                  event: happened,
                  results: pos.history,
                  answers: pos.answers,
                  refused,
                  allowed,
                  fallback,
                }),
                returns: CoordinatorMove,
                timeout: duration(launch.timeout),
                project: p.projectId,
                title: `${setup.key} Coordinator`,
                ...(launch.model === null ? {} : { model: launch.model }),
                runtimeMode: launch.runtimeMode,
                interactionMode: launch.interactionMode,
                agentProfile: launch.agentProfile,
                toolOverrides: launch.toolOverrides,
                workspace: { type: "root" as const },
              }),
            );
      const move = proposed.outcome === "done" ? proposed.value : null;
      const threadId = proposed.thread?.threadId ?? null;
      const checked = checkMove({
        definition,
        situation,
        allowed,
        enabledGates: setup.enabledGates,
        ownersOnly: sealedRuns,
        move,
        ...(proposed.outcome === "failed" ? { failure: proposed.reason } : {}),
        budgetSpent: (name) => {
          const stage = stageOf(definition, name);
          // A stage with no retries is never "spent": the owner's Resume runs it again.
          return (
            stage !== undefined &&
            stage.retries > 0 &&
            (pos.failures.get(name) ?? 0) > allowanceOf(stage, pos)
          );
        },
      });
      const proposal = { kind: move?.kind ?? null, stage: move?.stage ?? null };
      if (checked._tag === "Run") {
        // Only an agent reads a note; the owner's answers wait for the next agent stage.
        if (stageOf(definition, checked.stage)?.kind === "agent") {
          const fresh = pos.answers.slice(pos.answersPassed);
          pos.answersPassed = pos.answers.length;
          const note = [
            move?.brief.trim() ?? "",
            ...fresh.map(
              (a) => `The owner was asked: ${a.question}\nThe owner answered: ${a.answer}`,
            ),
          ].filter((part) => part.length > 0);
          pos.note = note.length === 0 ? null : note.join("\n\n");
        }
        yield* event(p, runId, `ev:decided:${t}`, {
          kind: "coordinator.decided",
          actor: "coordinator",
          data: {
            iteration: t,
            move: proposal,
            stage: checked.stage,
            title: stageOf(definition, checked.stage)?.title ?? checked.stage,
            skipped: checked.skipped,
            skippedTitles: checked.skipped.map((name) => stageOf(definition, name)?.title ?? name),
            reason: move?.reason ?? "",
            threadId,
          },
        });
        return checked.stage;
      }
      if (checked._tag === "Ask") {
        yield* event(p, runId, `ev:decided:${t}`, {
          kind: "coordinator.decided",
          actor: "coordinator",
          data: { iteration: t, move: proposal, reason: move?.reason ?? "", threadId },
        });
        const answer = yield* askOwner(p, runId, `question:${t}`, {
          title: checked.question,
          kind: "question",
          choices: [{ value: "answer", requireReason: true }],
          data: { stage: null, reason: move?.reason ?? "", ownerReason: checked.ownerReason },
          actor: "coordinator",
        });
        pos.answers.push({ question: checked.question, answer: answer.comment ?? "" });
        refused.length = 0;
        continue;
      }
      // The owner decides on a spent budget; it does not count toward the default (6.3, rule 3).
      const counts = !(checked.rule === "budget-spent" && proposal.stage !== null);
      const line = `Your choice of ${proposal.stage ?? proposal.kind ?? "a move"} was refused: ${checked.detail}.`;
      if (counts) refused.push(line);
      yield* event(p, runId, `ev:refused:${t}`, {
        kind: "coordinator.refused",
        actor: "factory",
        data: {
          iteration: t,
          move: proposal,
          rule: checked.rule,
          detail: checked.detail,
          inARow: refused.length,
          threadId,
        },
      });
      if (!counts && proposal.stage !== null) {
        const stage = stageOf(definition, proposal.stage)!;
        const allowance = allowanceOf(stage, pos);
        yield* askOwner(p, runId, `budget:${stage.name}:c${t}`, {
          title: `${stage.title} failed (${allowance} of ${allowance}). Run paused`,
          kind: "budget",
          choices: [{ value: "retry" }],
          data: { stage: stage.name, failures: pos.failures.get(stage.name) ?? 0 },
        });
        bump(pos.grants, stage.name);
        continue;
      }
      // A coordinator that cannot start will not start on a retry: the frozen definition decides.
      if (launch.blocked !== null || refused.length >= REFUSALS_BEFORE_DEFAULT) {
        if (fallback === null) return yield* stop("no-next-stage");
        pos.note = null;
        yield* event(p, runId, `ev:defaulted:${t}`, {
          kind: "coordinator.defaulted",
          actor: "factory",
          data: {
            iteration: t,
            stage: fallback,
            title: stageOf(definition, fallback)?.title ?? fallback,
            blocked: launch.blocked,
          },
        });
        return fallback;
      }
    }
  });

  const runAgentStage = Effect.fn("factory.agentStage")(function* (
    p: FactoryRunPayload,
    runId: string,
    definition: FrozenDefinition,
    setup: RunSetup,
    stage: FrozenStage,
    n: number,
    pos: Position,
  ) {
    const continuing = stage.session === "continue" ? pos.threads.get(stage.name) : undefined;
    const launch = yield* step(
      `launch:${stage.name}:${n}`,
      { returns: json<StageLaunch>() },
      port.launch(p, definition, stage.name, setup),
    );
    if (launch.blocked !== null) {
      yield* askOwner(p, runId, `question:${stage.name}:${n}:blocked`, {
        title: launch.blocked,
        kind: "question",
        choices: [{ value: "answer", requireReason: true }],
        // A provider or server only the instance's settings can add.
        data: { stage: stage.name, ownerReason: "sign-in" },
      });
      return null;
    }
    yield* event(p, runId, `ev:stage:${stage.name}:${n}`, {
      kind: "stage.started",
      actor: "factory",
      data: {
        stage: stage.name,
        title: stage.title,
        iteration: n,
        runtimeMode: launch.runtimeMode,
        requestedRuntimeMode: launch.requestedRuntimeMode,
      },
    });
    if (launch.runtimeMode !== launch.requestedRuntimeMode && continuing === undefined) {
      yield* event(p, runId, `ev:capped:${stage.name}:${n}`, {
        kind: "stage.capped",
        actor: "factory",
        data: {
          stage: stage.name,
          title: stage.title,
          iteration: n,
          requested: launch.requestedRuntimeMode,
          granted: launch.runtimeMode,
          by: "instance",
        },
      });
    }
    // Made in its own step, not by the agent's launch: a retried launch would ask for the
    // branch again, and the task's later stages must find the same folder.
    if (pos.worktree === null) {
      pos.worktree = yield* step(
        "worktree",
        { returns: Schema.String },
        port.prepareWorktree(p, setup),
      );
    }
    const worktree = pos.worktree;
    const brief = buildBrief({
      definition,
      setup,
      stage,
      latest: pos.latest,
      sendBack: pos.sendBack,
      continuing: continuing !== undefined,
      note: pos.note,
      instanceNote: launch.instanceNote ?? null,
      ...(launch.files === undefined ? {} : { files: launch.files }),
      readOnly: launch.interactionMode === "plan",
    });
    pos.note = null;
    const result = yield* within(
      FACTORY_POOL,
      { limit: setup.poolSize },
      agent(`stage:${stage.name}:${n}`, {
        brief,
        returns: AgentStageResult,
        timeout: duration(launch.timeout),
        ...(continuing !== undefined
          ? { thread: { threadId: continuing } }
          : {
              project: p.projectId,
              title: `${setup.key} ${stage.title}`,
              ...(launch.model === null ? {} : { model: launch.model }),
              runtimeMode: launch.runtimeMode,
              interactionMode: launch.interactionMode,
              agentProfile: launch.agentProfile,
              toolOverrides: launch.toolOverrides,
              ...(launch.attachments === undefined ? {} : { attachments: launch.attachments }),
              workspace: {
                type: "existing_worktree" as const,
                worktreePath: worktree,
                branch: setup.branch,
              },
            }),
      }),
    );
    pos.threads.set(stage.name, result.thread.threadId);
    const record: StageRecord = {
      stage: stage.name,
      kind: "agent",
      iteration: n,
      outcome: result.value.outcome,
      summary: result.value.summary,
      findings: result.value.findings,
      criteria: result.value.criteria,
      question: result.value.question,
      threadId: result.thread.threadId,
      requestedRuntimeMode: launch.requestedRuntimeMode,
      runtimeMode: launch.runtimeMode,
      output: result.value,
    };
    yield* step(
      `result:${stage.name}:${n}`,
      { returns: nothing },
      port.recordStage(p, runId, `result:${stage.name}:${n}`, record),
    );
    return record;
  });

  /**
   * One fixer turn for a stage whose retries are spent (D37). True when it fixed the cause; an
   * owner-only cause is asked here and the answer comes back for the stage; false leaves the
   * budget stop to the caller.
   */
  const runFixer = Effect.fn("factory.fixer")(function* (
    p: FactoryRunPayload,
    runId: string,
    definition: FrozenDefinition,
    setup: RunSetup,
    stage: FrozenStage,
    pos: Position,
  ) {
    const k = bump(pos.fixes, stage.name);
    const name = `fixer:${stage.name}:${k}`;
    const launch = yield* step(
      `fixer-launch:${stage.name}:${k}`,
      { returns: json<StageLaunch>() },
      port.launch(p, definition, stage.name, setup, "fixer"),
    );
    yield* event(p, runId, `ev:fixer:${stage.name}:${k}`, {
      kind: "fixer.started",
      actor: "factory",
      data: { stage: stage.name, title: stage.title, round: k },
    });
    if (pos.worktree === null) {
      pos.worktree = yield* step(
        "worktree",
        { returns: Schema.String },
        port.prepareWorktree(p, setup),
      );
    }
    const failures = pos.history
      .filter((record) => record.stage === stage.name && record.outcome !== "pass")
      .slice(-3);
    const result =
      launch.blocked !== null
        ? { outcome: "failed" as const, reason: launch.blocked, thread: undefined }
        : yield* within(
            FACTORY_POOL,
            { limit: setup.poolSize },
            agent.try(name, {
              brief: fixerBrief({
                setup,
                stage,
                failures,
                instanceNote: launch.instanceNote ?? null,
                files: launch.files ?? [],
              }),
              ...(launch.attachments === undefined ? {} : { attachments: launch.attachments }),
              returns: FixerResult,
              timeout: duration(launch.timeout),
              project: p.projectId,
              title: `${setup.key} Fixer`,
              ...(launch.model === null ? {} : { model: launch.model }),
              runtimeMode: launch.runtimeMode,
              interactionMode: "default",
              agentProfile: launch.agentProfile,
              toolOverrides: launch.toolOverrides,
              workspace: {
                type: "existing_worktree" as const,
                worktreePath: pos.worktree,
                branch: setup.branch,
              },
            }),
          );
    const value = result.outcome === "done" ? result.value : null;
    const threadId = result.thread?.threadId ?? null;
    const outcome = value?.outcome ?? "failed";
    yield* event(p, runId, `ev:fixed:${stage.name}:${k}`, {
      kind: "fixer.finished",
      actor: "agent",
      data: {
        stage: stage.name,
        title: stage.title,
        round: k,
        outcome,
        cause: value?.cause ?? (result.outcome === "failed" ? result.reason : ""),
        summary: value?.summary ?? "",
        ownerReason: value?.ownerReason ?? null,
        threadId,
      },
    });
    if (value === null || outcome === "failed") return false;
    if (outcome === "fixed") return true;
    const question = value.question ?? value.cause;
    const answer = yield* askOwner(p, runId, `question:${name}`, {
      title: question,
      kind: "question",
      choices: [{ value: "answer", requireReason: true }],
      data: { stage: stage.name, ownerReason: value.ownerReason ?? "business-rule", threadId },
    });
    return { kind: "answer", question, answer: answer.comment ?? "" } satisfies SendBack;
  });

  const runCheckStage = Effect.fn("factory.checkStage")(function* (
    p: FactoryRunPayload,
    runId: string,
    definition: FrozenDefinition,
    setup: RunSetup,
    stage: FrozenStage,
    n: number,
    pos: Position,
  ) {
    if (!pos.commandsApproved) {
      const commands = Object.entries(definition.checks).flatMap(([check, list]) =>
        list.map((command) => ({ check, name: command.name, run: command.run, cwd: command.cwd })),
      );
      const asking = `commands:${definition.commandsHash.slice(0, 8)}`;
      if (sealedRuns && setup.sealed === true) {
        // D37: the container is the sandbox, so its commands run as written. No approval row.
        yield* event(p, runId, `ev:unapproved:${asking}`, {
          kind: "commands.unapproved",
          actor: "factory",
          data: { commandsHash: definition.commandsHash, commands, reason: "sealed" },
        });
      } else {
        yield* askOwner(p, runId, asking, {
          title: "New check commands wait for your approval",
          kind: "commands",
          choices: [{ value: "approve" }],
          data: { commandsHash: definition.commandsHash, commands },
        });
      }
      pos.commandsApproved = true;
    }
    yield* event(p, runId, `ev:stage:${stage.name}:${n}`, {
      kind: "stage.started",
      actor: "factory",
      data: { stage: stage.name, title: stage.title, iteration: n },
    });
    const name = `checks:${stage.name}:${n}`;
    const worktree = pos.worktree;
    const run: CheckRun =
      worktree === null
        ? { outcome: "fail", commands: [] }
        : yield* within(
            FACTORY_POOL,
            { limit: setup.poolSize },
            step(
              name,
              { returns: json<CheckRun>() },
              port.runChecks(p, runId, name, worktree, stage.check ?? "", definition),
            ),
          );
    const failed = run.commands.filter((command) => command.required && command.exitCode !== 0);
    const record: StageRecord = {
      stage: stage.name,
      kind: "check",
      iteration: n,
      outcome: run.outcome,
      summary:
        worktree === null
          ? "No worktree to run the checks in."
          : failed.length === 0
            ? `${run.commands.length} commands passed.`
            : `${failed.length} of ${run.commands.length} commands failed: ${failed.map((c) => c.name).join(", ")}.`,
      findings: failed.map(
        (command) => `${command.name} exited ${command.exitCode}:\n${command.tail}`,
      ),
      criteria: [],
      question: null,
      threadId: null,
      requestedRuntimeMode: null,
      runtimeMode: null,
      output: run,
    };
    yield* step(
      `result:${stage.name}:${n}`,
      { returns: nothing },
      port.recordStage(p, runId, `result:${stage.name}:${n}`, record),
    );
    return record;
  });

  const body = Effect.fn("factory.run")(function* (
    port_: FactoryStepPort["Service"],
    p: FactoryRunPayload,
    run: { readonly id: string },
  ) {
    yield* tags(["factory", `factory-project:${p.projectId}`, `factory-task:${p.taskId}`]);
    const definition = yield* step(
      "definition",
      { returns: json<FrozenDefinition>() },
      port_.definition(p),
    );
    const setup = yield* step("setup", { returns: json<RunSetup>() }, port_.setup(p, run.id));
    yield* title(`${setup.key} ${setup.title}`);
    yield* event(p, run.id, "ev:started", {
      kind: "run.started",
      actor: "factory",
      data: { runId: run.id, attempt: p.attempt },
    });

    const pos: Position = {
      stage: definition.start,
      sendBack: null,
      runs: new Map(),
      failures: new Map(),
      grants: new Map(),
      threads: new Map(),
      latest: {},
      worktree: null,
      pullRequest: null,
      rounds: 0,
      seen: [],
      commandsApproved: setup.commandsApproved,
      fixes: new Map(),
      turns: 0,
      turnsAllowed: definition.maxIterations,
      history: [],
      answers: [],
      answersPassed: 0,
      note: null,
    };
    const next = (situation: Situation, happened: CoordinatorEvent) =>
      decide(p, run.id, definition, setup, pos, situation, happened);
    pos.stage = yield* next({ after: null, failed: false }, { kind: "started" });
    let turnsAllowed = definition.maxIterations;

    for (let i = 1; ; i++) {
      // Version 2 counts coordinator turns against the limit instead, in `decide`.
      if (!coordinated && i > turnsAllowed) {
        yield* askOwner(p, run.id, `budget:run:${i}`, {
          title: `The run reached its limit of ${turnsAllowed} steps. Run paused`,
          kind: "budget",
          choices: [{ value: "retry" }],
          data: { stage: pos.stage, failures: turnsAllowed },
        });
        turnsAllowed += definition.maxIterations;
      }
      const stage = stageOf(definition, pos.stage);
      if (stage === undefined) return yield* stop(`unknown-stage: ${pos.stage}`);
      const n = bump(pos.runs, stage.name);

      let record: StageRecord | null = null;
      switch (stage.kind) {
        case "agent": {
          record = yield* runAgentStage(p, run.id, definition, setup, stage, n, pos);
          if (record === null) continue;
          break;
        }
        case "check": {
          record = yield* runCheckStage(p, run.id, definition, setup, stage, n, pos);
          break;
        }
        case "gate": {
          const approval = yield* askOwner(p, run.id, `gate:${stage.name}:${n}`, {
            title: stage.title,
            kind: "gate",
            choices: stage.choices.map((value) => ({
              value,
              requireReason: stage.requireReason.includes(value),
            })),
            data: { stage: stage.name, shows: stage.shows },
          });
          // The owner's answer wrote its own history line with its approval row.
          if (approval.decision === "reject") {
            return yield* stop(`rejected: ${approval.comment ?? ""}`);
          }
          if (approval.decision === "request-changes" && stage.onChanges !== null) {
            pos.sendBack = { kind: "gate", stage: stage.title, comment: approval.comment ?? "" };
            pos.stage = stage.onChanges;
          } else {
            pos.sendBack = null;
            pos.stage = yield* next(
              { after: stage.name, failed: false },
              { kind: "approved", stage: stage.name },
            );
          }
          continue;
        }
        case "pr": {
          const opened = yield* within(
            FACTORY_POOL,
            { limit: setup.poolSize },
            step(
              `pr:open:${n}`,
              { returns: json<PullRequestOpened>() },
              port_.openPullRequest(p, run.id, {
                round: pos.rounds,
                worktree: pos.worktree ?? "",
                branch: setup.branch,
                baseBranch: setup.baseBranch,
                title: `${setup.key} ${setup.title}`,
                body: pullRequestBody({ setup, latest: pos.latest }),
                draft: stage.draft,
              }),
            ),
          );
          if (pos.pullRequest === null) {
            yield* subject(opened.url);
            yield* event(p, run.id, `ev:pr:opened:${n}`, {
              kind: "pr.opened",
              actor: "factory",
              data: { number: opened.number, url: opened.url },
            });
          } else {
            yield* event(p, run.id, `ev:pr:pushed:${n}`, {
              kind: "pr.pushed",
              actor: "factory",
              data: { number: opened.number, round: pos.rounds, commit: opened.commit },
            });
          }
          pos.pullRequest = opened;
          if (!stage.watch) return { outcome: "opened" as const };
          let look: PullRequestLook | null = null;
          for (let k = 1; ; k++) {
            yield* sleep(`pr:wait:${n}:${k}`, duration(setup.lookEvery));
            look = yield* step(
              `pr:look:${n}:${k}`,
              { returns: json<PullRequestLook>() },
              port_.lookPullRequest(p, opened, pos.seen),
            );
            if (look.state !== "open" || look.comments.length > 0) break;
          }
          if (look.state === "merged") {
            yield* event(p, run.id, `ev:pr:merged`, {
              kind: "pr.merged",
              actor: "engine",
              data: { number: opened.number, url: opened.url },
            });
            return { outcome: "merged" as const };
          }
          if (look.state === "closed") {
            yield* event(p, run.id, `ev:pr:closed`, {
              kind: "pr.closed",
              actor: "engine",
              data: { number: opened.number, url: opened.url },
            });
            return yield* stop("pr-closed");
          }
          pos.seen.push(...look.comments.map((comment) => comment.id));
          pos.rounds += 1;
          const allowance = stage.retries * (1 + (pos.grants.get(stage.name) ?? 0));
          if (pos.rounds > allowance) {
            yield* askOwner(p, run.id, `budget:${stage.name}:${pos.rounds}`, {
              title: `Review rounds spent (${allowance} of ${allowance}). Run paused`,
              kind: "budget",
              choices: [{ value: "retry" }],
              data: { stage: stage.name, failures: allowance },
            });
            bump(pos.grants, stage.name);
          }
          yield* event(p, run.id, `ev:pr:feedback:${pos.rounds}`, {
            kind: "pr.feedback",
            actor: "factory",
            data: {
              number: opened.number,
              round: pos.rounds,
              rounds: stage.retries,
              comments: look.comments.map(({ id, author, url, path, line }) => ({
                id,
                author,
                url,
                path,
                line,
              })),
            },
          });
          const back = stage.next[0];
          if (back === undefined) {
            yield* askOwner(p, run.id, `question:${stage.name}:${pos.rounds}`, {
              title: "New review comments, and no stage is set to answer them",
              kind: "question",
              choices: [{ value: "answer", requireReason: true }],
              data: { stage: stage.name },
            });
            continue;
          }
          pos.sendBack = { kind: "review", round: pos.rounds, comments: look.comments };
          pos.stage = yield* next(
            { after: stage.name, failed: false },
            {
              kind: "feedback",
              round: pos.rounds,
              comments: look.comments.map(
                (comment) =>
                  `${comment.author ?? "someone"}${comment.path === null ? "" : ` on ${comment.path}${comment.line === null ? "" : `:${comment.line}`}`}: ${comment.body}`,
              ),
            },
          );
          continue;
        }
      }

      pos.latest[stage.name] = record;
      pos.history.push(record);
      yield* event(p, run.id, `ev:finished:${stage.name}:${n}`, {
        kind: "stage.finished",
        actor: stage.kind === "agent" ? "agent" : "factory",
        data: {
          stage: stage.name,
          title: stage.title,
          iteration: n,
          outcome: record.outcome,
          summary: record.summary.split("\n")[0],
          threadId: record.threadId,
        },
      });

      if (record.outcome === "pass") {
        pos.sendBack = null;
        pos.stage = yield* next({ after: stage.name, failed: false }, { kind: "finished", record });
        continue;
      }
      if (record.outcome === "blocked") {
        const answer = yield* askOwner(p, run.id, `question:${stage.name}:${n}`, {
          title: record.question ?? `${stage.title} needs an answer`,
          kind: "question",
          choices: [{ value: "answer", requireReason: true }],
          data: {
            stage: stage.name,
            ownerReason:
              (record.output as { readonly ownerReason?: string | null } | null)?.ownerReason ??
              "business-rule",
          },
        });
        pos.sendBack = {
          kind: "answer",
          question: record.question ?? "",
          answer: answer.comment ?? "",
        };
        continue;
      }
      // A failed result: back to `onFail` within the stage's budget, else the fixer and then
      // the owner decides.
      const failures = bump(pos.failures, stage.name);
      const allowance = allowanceOf(stage, pos);
      if (stage.onFail === null || failures > allowance) {
        if (
          sealedRuns &&
          setup.sealed === true &&
          (pos.fixes.get(stage.name) ?? 0) < FIXER_ROUNDS
        ) {
          const fixed = yield* runFixer(p, run.id, definition, setup, stage, pos);
          if (fixed !== false) {
            // The cause is gone or answered: the same stage runs again with a fresh budget.
            bump(pos.grants, stage.name);
            pos.sendBack = fixed === true ? null : fixed;
            pos.stage = stage.name;
            continue;
          }
        }
        yield* askOwner(p, run.id, `budget:${stage.name}:${n}`, {
          title:
            stage.onFail === null
              ? `${stage.title} failed. Run paused`
              : `${stage.title} failed (${allowance} of ${allowance}). Run paused`,
          kind: "budget",
          choices: [{ value: "retry" }],
          data: { stage: stage.name, failures },
        });
        bump(pos.grants, stage.name);
      }
      pos.sendBack = { kind: "result", record };
      // With no `onFail` the owner's Resume tries the same stage again.
      pos.stage =
        stage.onFail === null
          ? stage.name
          : yield* next({ after: stage.name, failed: true }, { kind: "finished", record });
    }
  });

  return workflow(
    FACTORY_WORKFLOW,
    {
      version,
      payload: FactoryRunPayload,
      returns: Schema.Struct({ outcome: Schema.Literals(["merged", "opened"]) }),
      asks: {
        gate: "Factory gate",
        budget: "Factory retries spent",
        question: "Factory question",
        commands: "Factory commands",
      },
      onEnd: (payload, end) => port.runEnded(payload, end),
    },
    (payload, run) => body(port, payload, run),
  );
};
