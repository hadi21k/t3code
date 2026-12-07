// @effect-diagnostics nodeBuiltinImport:off - an imported setup's digest is one plain call.
import * as NodeCrypto from "node:crypto";

import {
  type FactoryApprovalAnswerInput,
  type FactoryTaskCancelInput,
  type FactoryTaskId,
  type FactoryTaskChangesInput,
  type FactoryTaskChangesResult,
  type FactoryTaskResumeInput,
  type FactoryBoardStreamItem,
  type FactoryBoardSubscribeInput,
  type FactoryCommandAck,
  type FactoryDefinitionHistoryResult,
  type FactoryDefinitionImportInput,
  type FactoryKnowledgeUpdateInput,
  MAX_FACTORY_KNOWLEDGE,
  type FactoryKnowledgeUpdateResult,
  type FactoryObjectiveCommandInput,
  type FactoryObjectiveCommandResult,
  type FactoryDefinitionReadResult,
  type FactoryReportDays,
  type FactoryReports,
  type FactoryDefinitionRestoreInput,
  type FactoryDefinitionSaveInput,
  type FactoryDefinitionSaveResult,
  type FactoryDefinitionStarterInput,
  type FactoryDefinitionVersionInput,
  type FactoryDefinitionVersionResult,
  type FactoryProjectEnableInput,
  type FactoryProjectUpdateInput,
  FactoryRequestError,
  type FactoryTaskArchiveInput,
  type FactoryTaskCreateInput,
  type FactoryTaskCreateResult,
  type FactoryTaskMoveInput,
  type FactoryTaskMoveResult,
  type FactoryTaskStreamItem,
  type FactoryTaskSubscribeInput,
  type FactoryTaskUpdateInput,
  type ProjectId,
  type FactoryBenchDetail,
  type FactoryBenchList,
  type FactoryBenchOptions,
  type FactoryBenchSettings,
  type FactoryBenchStartInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as FactoryBoard from "./FactoryBoard.ts";
import {
  factoryInstanceCap,
  type FactoryInstanceState,
  factoryProjectUnavailable,
} from "./factoryCards.ts";
import * as FactoryDefinitions from "./FactoryDefinitions.ts";
import * as FactoryStore from "./FactoryStore.ts";
import { cleanEntries } from "./knowledge.ts";
import { FACTORY_STARTER_WORKFLOW, STARTER_QUESTION } from "./starter/factoryStarterRun.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as FactoryTaskFiles from "./FactoryTaskFiles.ts";
import * as FactoryTasks from "./FactoryTasks.ts";
import * as FactoryObjectives from "./objectives/FactoryObjectives.ts";
import * as ObjectiveStore from "./objectives/ObjectiveStore.ts";
import * as FactoryFileStore from "./record/FactoryFileStore.ts";
import * as FactoryRunRecord from "./record/FactoryRunRecord.ts";
import * as FactoryChanges from "./run/FactoryChanges.ts";
import * as FactoryRuns from "./run/FactoryRuns.ts";
import * as FactoryRunStore from "./run/FactoryRunStore.ts";
import * as FactoryRunView from "./run/FactoryRunView.ts";
import type { FactoryStepError } from "./run/FactoryStepPort.ts";
import * as FactoryBenchStore from "./bench/FactoryBenchStore.ts";
import { FACTORY_BENCH_WORKFLOW } from "./bench/benchWorkflow.ts";

/**
 * What the WebSocket handlers call. It checks the Labs switch, finds the project, answers a
 * retried command from its receipt, and maps errors; the rules live in the services behind it.
 */
export class FactoryRpc extends Context.Service<
  FactoryRpc,
  {
    readonly subscribeBoard: (
      input: FactoryBoardSubscribeInput,
    ) => Stream.Stream<FactoryBoardStreamItem, FactoryRequestError>;
    readonly subscribeTask: (
      input: FactoryTaskSubscribeInput,
    ) => Stream.Stream<FactoryTaskStreamItem, FactoryRequestError>;
    readonly createTask: (
      input: FactoryTaskCreateInput,
      session: FactoryTasks.FactorySession,
    ) => Effect.Effect<FactoryTaskCreateResult, FactoryRequestError>;
    readonly updateTask: (
      input: FactoryTaskUpdateInput,
      session: FactoryTasks.FactorySession,
    ) => Effect.Effect<
      { readonly sequence: number; readonly replayed: boolean; readonly revision: number },
      FactoryRequestError
    >;
    readonly moveTask: (
      input: FactoryTaskMoveInput,
      session: FactoryTasks.FactorySession,
    ) => Effect.Effect<FactoryTaskMoveResult, FactoryRequestError>;
    readonly readDefinition: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<FactoryDefinitionReadResult, FactoryRequestError>;
    /** The board's reports from the run record (D40), over the board's window. */
    readonly reports: (input: {
      readonly projectId: ProjectId;
      readonly days?: FactoryReportDays | undefined;
    }) => Effect.Effect<FactoryReports, FactoryRequestError>;
    readonly saveDefinition: (
      input: FactoryDefinitionSaveInput,
      session: FactoryTasks.FactorySession,
    ) => Effect.Effect<FactoryDefinitionSaveResult, FactoryRequestError>;
    readonly createStarter: (
      input: FactoryDefinitionStarterInput,
      session: FactoryTasks.FactorySession,
    ) => Effect.Effect<FactoryDefinitionSaveResult, FactoryRequestError>;
    readonly definitionHistory: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<FactoryDefinitionHistoryResult, FactoryRequestError>;
    readonly definitionVersion: (
      input: FactoryDefinitionVersionInput,
    ) => Effect.Effect<FactoryDefinitionVersionResult, FactoryRequestError>;
    readonly restoreDefinition: (
      input: FactoryDefinitionRestoreInput,
      session: FactoryTasks.FactorySession,
    ) => Effect.Effect<FactoryDefinitionSaveResult, FactoryRequestError>;
    readonly importDefinition: (
      input: FactoryDefinitionImportInput,
      session: FactoryTasks.FactorySession,
    ) => Effect.Effect<FactoryDefinitionSaveResult, FactoryRequestError>;
    /** The owner's change to one knowledge entry (D55); the project's entries after it. */
    readonly updateKnowledge: (
      input: FactoryKnowledgeUpdateInput,
    ) => Effect.Effect<FactoryKnowledgeUpdateResult, FactoryRequestError>;
    readonly enableProject: (
      input: FactoryProjectEnableInput,
      session: FactoryTasks.FactorySession,
    ) => Effect.Effect<FactoryCommandAck, FactoryRequestError>;
    readonly archiveTask: (
      input: FactoryTaskArchiveInput,
      session: FactoryTasks.FactorySession,
    ) => Effect.Effect<FactoryCommandAck, FactoryRequestError>;
    readonly updateProject: (
      input: FactoryProjectUpdateInput,
      session: FactoryTasks.FactorySession,
    ) => Effect.Effect<FactoryCommandAck, FactoryRequestError>;
    readonly cancelTask: (
      input: FactoryTaskCancelInput,
      session: FactoryTasks.FactorySession,
    ) => Effect.Effect<FactoryCommandAck, FactoryRequestError>;
    readonly resumeTask: (
      input: FactoryTaskResumeInput,
      session: FactoryTasks.FactorySession,
    ) => Effect.Effect<FactoryCommandAck, FactoryRequestError>;
    readonly answer: (
      input: FactoryApprovalAnswerInput,
      session: FactoryTasks.FactorySession,
    ) => Effect.Effect<FactoryCommandAck, FactoryRequestError>;
    readonly taskChanges: (
      input: FactoryTaskChangesInput,
    ) => Effect.Effect<FactoryTaskChangesResult, FactoryRequestError>;
    /** Benchmarks (D44): what to compare, the runs, one run's comparison, start, cancel, caps. */
    readonly benchOptions: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<FactoryBenchOptions, FactoryRequestError>;
    readonly benchList: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<FactoryBenchList, FactoryRequestError>;
    readonly benchDetail: (input: {
      readonly projectId: ProjectId;
      readonly benchId: string;
    }) => Effect.Effect<FactoryBenchDetail, FactoryRequestError>;
    readonly benchStart: (
      input: FactoryBenchStartInput,
    ) => Effect.Effect<FactoryCommandAck & { readonly benchId: string }, FactoryRequestError>;
    readonly benchCancel: (input: {
      readonly projectId: ProjectId;
      readonly benchId: string;
    }) => Effect.Effect<FactoryCommandAck, FactoryRequestError>;
    readonly benchSettings: (input: {
      readonly projectId: ProjectId;
      readonly settings: FactoryBenchSettings;
    }) => Effect.Effect<FactoryCommandAck, FactoryRequestError>;
    /** The owner's change to an objective (D47): create it, edit or approve its breakdown, review a milestone, stop it. */
    readonly objectiveCommand: (
      input: FactoryObjectiveCommandInput,
      session: FactoryTasks.FactorySession,
    ) => Effect.Effect<FactoryObjectiveCommandResult, FactoryRequestError>;
  }
>()("t3/factory/FactoryRpc") {}

const jsonText = (value: unknown): string => JSON.stringify(value) ?? "null";

const disabled = () =>
  new FactoryRequestError({
    reason: "factory-disabled",
    message: "The Software Factory is off on this instance. Turn it on in Settings, Labs.",
  });

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const store = yield* FactoryStore.FactoryStore;
  const definitions = yield* FactoryDefinitions.FactoryDefinitions;
  const workflows = yield* Workflows.Workflows;
  const tasks = yield* FactoryTasks.FactoryTasks;
  const board = yield* FactoryBoard.FactoryBoard;
  const objectives = yield* FactoryObjectives.FactoryObjectives;
  const objectiveStore = yield* ObjectiveStore.ObjectiveStore;
  const runs = yield* FactoryRuns.FactoryRuns;
  const changes = yield* FactoryChanges.FactoryChanges;
  const record = yield* FactoryRunRecord.FactoryRunRecord;
  const benches = yield* FactoryBenchStore.FactoryBenchStore;

  // A benchmark's store failure is the server's, as any other store's.
  const benchOp = <A>(effect: Effect.Effect<A, FactoryStepError>) => effect.pipe(Effect.orDie);

  // A storage failure is not the client's to handle; it surfaces as a defect in the server log.
  const orDieOnStore = <A, R>(
    effect: Effect.Effect<A, FactoryStore.FactoryStoreError | FactoryRequestError, R>,
  ) =>
    effect.pipe(
      Effect.catchTags({ FactoryStoreError: (error) => Effect.die(error) }),
    ) as Effect.Effect<A, FactoryRequestError, R>;

  /** The Labs switch: off, every factory method refuses and does nothing. */
  const instance: Effect.Effect<FactoryInstanceState, FactoryRequestError> = Effect.gen(
    function* () {
      const current = yield* settings.getSettings.pipe(Effect.orDie);
      if (!current.factoryEnabled) return yield* disabled();
      return {
        sealed: current.factorySealedInstance,
        maxConcurrentRuns: current.factoryMaxConcurrentRuns,
      };
    },
  );

  const projectOf = Effect.fn("FactoryRpc.project")(function* (projectId: ProjectId) {
    const row = yield* projects.get(projectId).pipe(Effect.orDie);
    if (Option.isNone(row))
      return yield* new FactoryRequestError({
        reason: "not-found",
        message: "This project does not exist on this instance.",
      });
    return {
      projectId,
      title: row.value.title,
      workspaceRoot: row.value.workspaceRoot,
    };
  });

  /** The project's main checkout and its definition folder on this instance. */
  const locationOf = Effect.fn("FactoryRpc.location")(function* (projectId: ProjectId) {
    const project = yield* projectOf(projectId);
    const row = yield* orDieOnStore(store.getProject(projectId));
    return {
      projectId,
      workspaceRoot: project.workspaceRoot,
      folder: Option.match(row, { onNone: () => ".factory", onSome: (value) => value.folder }),
    };
  });

  const open = Effect.fn("FactoryRpc.open")(function* () {
    const state = yield* instance;
    yield* orDieOnStore(store.ready);
    return state;
  });

  /** Ends a factory stream when the Labs switch turns off. */
  const untilDisabled = <A, E>(stream: Stream.Stream<A, E>) =>
    stream.pipe(
      Stream.interruptWhen(
        settings.streamChanges.pipe(
          Stream.filter((next) => !next.factoryEnabled),
          Stream.take(1),
          Stream.runDrain,
        ),
      ),
    );

  const viewStream = <A>(
    projectId: ProjectId,
    view: (
      context: FactoryBoard.FactoryViewContext,
    ) => Stream.Stream<A, FactoryStore.FactoryStoreError | FactoryRequestError>,
  ) =>
    untilDisabled(
      Stream.unwrap(
        Effect.gen(function* () {
          const state = yield* open();
          const project = yield* projectOf(projectId);
          return view({ project, instance: state });
        }),
      ).pipe(
        Stream.catchTags({ FactoryStoreError: (error) => Stream.die(error) }),
      ) as Stream.Stream<A, FactoryRequestError>,
    );

  /** A retried command answers what it answered the first time and changes nothing. */
  const once = <A>(
    requestId: string,
    payload: unknown,
    run: Effect.Effect<A, FactoryStore.FactoryStoreError | FactoryRequestError>,
  ): Effect.Effect<A, FactoryRequestError> => {
    const replay = Effect.gen(function* () {
      const receipt = yield* orDieOnStore(store.getReceipt(requestId));
      if (Option.isNone(receipt)) return Option.none<A>();
      if (jsonText(receipt.value.payload) !== jsonText(payload))
        return yield* new FactoryRequestError({
          reason: "request-reused",
          message: "This request id was already used for a different change.",
        });
      return Option.some({ ...(receipt.value.response as object), replayed: true } as A);
    });
    return Effect.gen(function* () {
      const first = yield* replay;
      if (Option.isSome(first)) return first.value;
      // Two sends of one request can race. The loser fails on the receipt insert, or sees the
      // winner's revision as stale; either way it answers with the winner's receipt.
      return yield* run.pipe(
        Effect.catchTags({
          FactoryStoreError: (error) =>
            replay.pipe(
              Effect.flatMap((answer) =>
                Option.isSome(answer) ? Effect.succeed(answer.value) : Effect.die(error),
              ),
            ),
          // Only the refusals a winning duplicate causes (stale; not found once it archived the
          // task; a save conflict with its own write) are answered from its receipt.
          FactoryRequestError: (error) =>
            error.reason !== "stale" &&
            error.reason !== "not-found" &&
            error.reason !== "save-conflict"
              ? Effect.fail(error)
              : replay.pipe(
                  Effect.flatMap((answer) =>
                    Effect.fromOption(answer).pipe(Effect.mapError(() => error)),
                  ),
                ),
        }),
      );
    });
  };

  /** Its setup is read only while the factory is on for the project, as the board is shown. */
  const readableSetup = Effect.fn("FactoryRpc.readableSetup")(function* (projectId: ProjectId) {
    yield* open();
    const location = yield* locationOf(projectId);
    const row = yield* orDieOnStore(store.getProject(projectId));
    if (Option.isNone(row) || !row.value.enabled)
      return yield* factoryProjectUnavailable(Option.isSome(row));
    return location;
  });

  /** A write to the stored setup, allowed while the factory is on for the project. */
  const writeDefinition = Effect.fn("FactoryRpc.writeDefinition")(function* (
    method: string,
    input: { readonly requestId: string; readonly projectId: ProjectId },
    session: FactoryTasks.FactorySession,
    write: (
      location: FactoryDefinitions.FactoryProjectLocation,
      author: FactoryStore.FactorySetupAuthor,
      afterWrite: FactoryDefinitions.FactorySaveHook,
    ) => Effect.Effect<
      Omit<FactoryDefinitionSaveResult, "sequence" | "replayed">,
      FactoryStore.FactoryStoreError | FactoryRequestError
    >,
  ) {
    yield* open();
    const location = yield* locationOf(input.projectId);
    const row = yield* orDieOnStore(store.getProject(input.projectId));
    if (Option.isNone(row) || !row.value.enabled)
      return yield* factoryProjectUnavailable(Option.isSome(row));
    // Receipts are kept for good; an imported setup's files are kept there as their digest only.
    const payload =
      "files" in input
        ? {
            ...input,
            files: NodeCrypto.createHash("sha256").update(jsonText(input.files)).digest("hex"),
          }
        : input;
    const receipt = {
      requestId: input.requestId,
      method,
      sessionId: session.sessionId,
      payload,
    };
    return yield* once(
      input.requestId,
      payload,
      // Only a write is kept: a refused write changed nothing, so its retry checks again.
      write(location, { actor: "owner", sessionId: session.sessionId }, (saved) =>
        store.recordReceipt({
          projectId: input.projectId,
          receipt,
          response: { ...saved, sequence: 0, replayed: false },
        }),
      ).pipe(Effect.map((saved) => ({ ...saved, sequence: 0, replayed: false }))),
    );
  });

  /** A run command kept by its request id, so a retry after a lost reply answers the same. */
  const runCommand = <E extends FactoryRequestError>(
    method: string,
    input: { readonly requestId: string; readonly taskId: FactoryTaskId },
    session: FactoryTasks.FactorySession,
    command: Effect.Effect<void, E>,
  ) =>
    once(
      input.requestId,
      input,
      Effect.gen(function* () {
        // The receipt follows the command, which may wait on the engine or be cut short; a retry
        // meanwhile finds the task already moved, and the change it made answers for it.
        const replayed = yield* command.pipe(
          Effect.matchEffect({
            onSuccess: () => Effect.succeed(false),
            onFailure: (error) =>
              store.lastTaskEvent(input.taskId, { dedupeKey: `cmd:${input.requestId}` }).pipe(
                Effect.orDie,
                Effect.flatMap((made) =>
                  Option.isSome(made) ? Effect.succeed(true) : Effect.fail(error),
                ),
              ),
          }),
        );
        const task = yield* orDieOnStore(store.getTask(input.taskId));
        const ack = {
          sequence: yield* orDieOnStore(store.highWater({ taskId: input.taskId })),
          replayed,
        };
        if (Option.isSome(task)) {
          yield* store.recordReceipt({
            projectId: task.value.projectId,
            receipt: {
              requestId: input.requestId,
              method,
              sessionId: session.sessionId,
              payload: input,
            },
            response: ack,
          });
        }
        return ack;
      }),
    );

  return FactoryRpc.of({
    subscribeBoard: (input) =>
      viewStream(input.projectId, (context) => board.subscribeBoard(context, input.afterSequence)),
    subscribeTask: (input) =>
      viewStream(input.projectId, (context) =>
        board.subscribeTask(context, input.number, input.afterSequence),
      ),
    createTask: Effect.fn("FactoryRpc.createTask")(function* (input, session) {
      yield* open();
      const project = yield* projectOf(input.projectId);
      return yield* once(input.requestId, input, tasks.create(project, input, session));
    }),
    updateTask: Effect.fn("FactoryRpc.updateTask")(function* (input, session) {
      yield* open();
      return yield* once(input.requestId, input, tasks.update(input, session));
    }),
    moveTask: Effect.fn("FactoryRpc.moveTask")(function* (input, session) {
      yield* open();
      return yield* once(input.requestId, input, tasks.move(projectOf, input, session));
    }),
    readDefinition: Effect.fn("FactoryRpc.readDefinition")(function* (input) {
      const location = yield* readableSetup(input.projectId);
      const read = yield* orDieOnStore(definitions.read(location));
      const knowledge = yield* orDieOnStore(store.knowledge(input.projectId));
      // What the starter found holds only while the current version is the one it stored.
      const entry = yield* orDieOnStore(store.currentSetup(input.projectId));
      const starter =
        Option.isSome(entry) && entry.value.kind !== "starter"
          ? Option.none()
          : yield* orDieOnStore(store.starter(input.projectId));
      return {
        ...read,
        knowledge,
        ...(Option.isNone(starter)
          ? {}
          : {
              starter: {
                state: starter.value.state,
                startedAt: starter.value.startedAt,
                failed: starter.value.failed.map((check) => ({
                  name: check.name,
                  source: check.source,
                  ...(check.ran === false ? { ran: false } : {}),
                  ...(check.tooLong === true ? { tooLong: true } : {}),
                })),
                ...(starter.value.state === "approval"
                  ? {
                      commands: starter.value.commands.map((command) => ({
                        name: command.name,
                        run: command.run,
                        source: command.source,
                        ...(command.fallback === undefined ? {} : { fallback: command.fallback }),
                      })),
                    }
                  : {}),
              },
            }),
      };
    }),
    reports: Effect.fn("FactoryRpc.reports")(function* (input) {
      yield* readableSetup(input.projectId);
      return yield* record
        .reports(input.projectId, input.days ?? FactoryBoard.OWNER_STOP_DAYS)
        .pipe(Effect.orDie);
    }),
    saveDefinition: Effect.fn("FactoryRpc.saveDefinition")(function* (input, session) {
      return yield* writeDefinition(
        "factory.definition.save",
        input,
        session,
        (location, author, kept) => definitions.save(location, input, author, kept),
      );
    }),
    // The setup appears when the draft ends (D55); a second request while it drafts joins it.
    createStarter: Effect.fn("FactoryRpc.createStarter")(function* (input, session) {
      const location = yield* readableSetup(input.projectId);
      if (input.answer !== undefined) {
        const waiting = yield* orDieOnStore(store.starter(input.projectId));
        if (
          Option.isNone(waiting) ||
          waiting.value.state !== "approval" ||
          waiting.value.runId === null
        )
          return yield* new FactoryRequestError({
            reason: "stale",
            message: "This draft is no longer waiting for an answer. Reload to see where it is.",
          });
        yield* workflows
          .answer(
            waiting.value.runId,
            STARTER_QUESTION,
            { choice: input.answer },
            { label: "you", sessionId: session.sessionId },
          )
          .pipe(Effect.orDie);
        // The page shows the draft going on at once, so the same buttons do not come back.
        yield* orDieOnStore(
          store.setStarter(input.projectId, waiting.value.runId, { kind: "resumed" }),
        );
        return {
          sequence: 0,
          replayed: false,
          written: false,
          drafting: true,
          problems: [],
          current: null,
          setupHash: "",
        };
      }
      const read = yield* orDieOnStore(definitions.read(location));
      if (read.current !== null)
        return yield* new FactoryRequestError({
          reason: "save-conflict",
          message:
            "This project already has a factory setup, so no starter was made. Reload to see it.",
        });
      if (!read.problems.some((problem) => problem.code === "no-setup"))
        return yield* new FactoryRequestError({
          reason: "setup-problem",
          message: `This project has a ${location.folder} that could not be imported, so no starter was made. Fix or remove it, or import a setup from a file.`,
        });
      if (yield* orDieOnStore(store.startStarter(input.projectId))) {
        const { runId } = yield* workflows
          .start(
            FACTORY_STARTER_WORKFLOW,
            { projectId: input.projectId },
            { idempotencyKey: `${FACTORY_STARTER_WORKFLOW}:${input.projectId}:${input.requestId}` },
          )
          .pipe(Effect.orDie);
        yield* orDieOnStore(store.setStarter(input.projectId, runId, { kind: "run" }));
      }
      return {
        sequence: 0,
        replayed: false,
        written: false,
        drafting: true,
        problems: [],
        current: null,
        setupHash: read.setupHash,
      };
    }),
    definitionHistory: Effect.fn("FactoryRpc.definitionHistory")(function* (input) {
      const location = yield* readableSetup(input.projectId);
      return yield* orDieOnStore(definitions.history(location));
    }),
    definitionVersion: Effect.fn("FactoryRpc.definitionVersion")(function* (input) {
      const location = yield* readableSetup(input.projectId);
      return yield* orDieOnStore(definitions.version(location, input.number));
    }),
    restoreDefinition: Effect.fn("FactoryRpc.restoreDefinition")(function* (input, session) {
      return yield* writeDefinition(
        "factory.definition.restore",
        input,
        session,
        (location, author, kept) => definitions.restore(location, input, author, kept),
      );
    }),
    importDefinition: Effect.fn("FactoryRpc.importDefinition")(function* (input, session) {
      return yield* writeDefinition(
        "factory.definition.import",
        input,
        session,
        (location, author, kept) =>
          definitions.importFiles(location, input, author, kept).pipe(
            // The setup's versions leave the knowledge out (D55); an import merges it by topic.
            Effect.tap((result) =>
              !result.written || input.knowledge === undefined || input.knowledge.length === 0
                ? Effect.void
                : store.saveKnowledge({
                    projectId: input.projectId,
                    entries: cleanEntries(input.knowledge, MAX_FACTORY_KNOWLEDGE),
                    source: { kind: "import" },
                  }),
            ),
          ),
      );
    }),
    updateKnowledge: Effect.fn("FactoryRpc.updateKnowledge")(function* (input) {
      yield* readableSetup(input.projectId);
      const change = input.change;
      if (change.kind === "remove") {
        yield* orDieOnStore(store.removeKnowledge(input.projectId, change.id));
      } else {
        const [entry] = cleanEntries([change]);
        if (entry !== undefined)
          yield* orDieOnStore(
            store.saveKnowledge({
              projectId: input.projectId,
              entries: [{ ...entry, id: change.id }],
              source: { kind: "owner" },
            }),
          );
      }
      return { entries: yield* orDieOnStore(store.knowledge(input.projectId)) };
    }),
    enableProject: Effect.fn("FactoryRpc.enableProject")(function* (input, session) {
      yield* open();
      const project = yield* projectOf(input.projectId);
      return yield* once(input.requestId, input, tasks.enableProject(project, input, session));
    }),
    archiveTask: Effect.fn("FactoryRpc.archiveTask")(function* (input, session) {
      yield* open();
      return yield* once(input.requestId, input, tasks.archive(input, session));
    }),
    updateProject: Effect.fn("FactoryRpc.updateProject")(function* (input, session) {
      const state = yield* open();
      const project = yield* projectOf(input.projectId);
      return yield* once(
        input.requestId,
        input,
        tasks.updateProject(project, input, session, factoryInstanceCap(state)),
      );
    }),
    cancelTask: Effect.fn("FactoryRpc.cancelTask")(function* (input, session) {
      yield* open();
      return yield* runCommand(
        "factory.task.cancel",
        input,
        session,
        runs.cancel(input.taskId, session, input.requestId),
      );
    }),
    resumeTask: Effect.fn("FactoryRpc.resumeTask")(function* (input, session) {
      yield* open();
      return yield* runCommand(
        "factory.task.resume",
        input,
        session,
        runs.resume(input.taskId, session, input.requestId),
      );
    }),
    answer: Effect.fn("FactoryRpc.answer")(function* (input, session) {
      yield* open();
      return yield* runCommand(
        "factory.approval.answer",
        input,
        session,
        runs.answer({
          taskId: input.taskId,
          question: input.question,
          decision: input.decision,
          comment: input.comment ?? null,
          session,
          requestId: input.requestId,
        }),
      );
    }),
    taskChanges: Effect.fn("FactoryRpc.taskChanges")(function* (input) {
      yield* open();
      const project = yield* projectOf(input.projectId);
      return yield* changes.read(project, input.number);
    }),
    benchOptions: Effect.fn("FactoryRpc.benchOptions")(function* (input) {
      yield* readableSetup(input.projectId);
      return yield* benchOp(benches.options(input.projectId));
    }),
    benchList: Effect.fn("FactoryRpc.benchList")(function* (input) {
      yield* readableSetup(input.projectId);
      return yield* benchOp(benches.list(input.projectId));
    }),
    benchDetail: Effect.fn("FactoryRpc.benchDetail")(function* (input) {
      yield* readableSetup(input.projectId);
      const detail = yield* benchOp(benches.detail(input.projectId, input.benchId));
      if (detail === null) {
        return yield* new FactoryRequestError({
          reason: "not-found",
          message: "This benchmark is not on this instance.",
        });
      }
      return detail;
    }),
    benchStart: Effect.fn("FactoryRpc.benchStart")(function* (input) {
      yield* readableSetup(input.projectId);
      // The request id names the benchmark, so a retried start finds the one it began.
      const known = yield* benchOp(benches.ownerOf(input.requestId));
      if (known !== null) {
        const same = yield* benchOp(benches.sameRequest(input.requestId, input));
        if (known.projectId !== input.projectId || !same) {
          return yield* new FactoryRequestError({
            reason: "request-reused",
            message: "This request id was already used for a different change.",
          });
        }
        if (known.runId === null && known.status === "running") {
          yield* workflows
            .start(
              FACTORY_BENCH_WORKFLOW,
              { benchId: input.requestId },
              { idempotencyKey: `factory-bench:${input.requestId}` },
            )
            .pipe(Effect.orDie);
        }
        return { sequence: 0, replayed: true, benchId: input.requestId };
      }
      const benchId = yield* benchOp(
        benches.create({
          benchId: input.requestId,
          projectId: input.projectId,
          kind: "candidate",
          candidate: input.candidate,
          cases: input.cases,
          capUsd: input.capUsd,
          actor: "owner",
        }),
      );
      yield* workflows
        .start(FACTORY_BENCH_WORKFLOW, { benchId }, { idempotencyKey: `factory-bench:${benchId}` })
        .pipe(Effect.orDie);
      return { sequence: 0, replayed: false, benchId };
    }),
    benchCancel: Effect.fn("FactoryRpc.benchCancel")(function* (input) {
      yield* readableSetup(input.projectId);
      const known = yield* benchOp(benches.ownerOf(input.benchId));
      if (known === null || known.projectId !== input.projectId) {
        return yield* new FactoryRequestError({
          reason: "not-found",
          message: "This benchmark is not on this instance.",
        });
      }
      // Marked first, so a benchmark whose run has not planned yet starts nothing either.
      yield* benchOp(benches.cancel(input.benchId));
      if (known.runId !== null) {
        yield* workflows.cancel(known.runId, "cancelled by the owner").pipe(Effect.ignore);
      }
      return { sequence: 0, replayed: known.status !== "running" };
    }),
    benchSettings: Effect.fn("FactoryRpc.benchSettings")(function* (input) {
      yield* readableSetup(input.projectId);
      yield* benchOp(benches.saveSettings(input.projectId, input.settings));
      return { sequence: 0, replayed: false };
    }),
    objectiveCommand: Effect.fn("FactoryRpc.objectiveCommand")(function* (input, session) {
      yield* open();
      return yield* once(
        input.requestId,
        input,
        Effect.gen(function* () {
          const result = yield* objectives.command(projectOf, input, session);
          const row = yield* objectiveStore.get(result.objectiveId);
          if (Option.isSome(row)) {
            yield* store.recordReceipt({
              projectId: row.value.projectId,
              receipt: {
                requestId: input.requestId,
                method: "factory.objective.command",
                sessionId: session.sessionId,
                payload: input,
              },
              response: result,
            });
          }
          return result;
        }),
      );
    }),
  });
});

/** Starts the scheduler, the observer, the read-only guard and the startup reconcile. */
const layerRunsStarted = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* (yield* FactoryRuns.FactoryRuns).start;
  }),
);

/** The same service over services the caller provides, for tests of its own rules. */
export const layerForTest = Layer.effect(FactoryRpc, make);

/** The factory module with its own services; the rest comes from the server. */
export const layer = Layer.mergeAll(
  Layer.effect(FactoryRpc, make),
  layerRunsStarted,
  FactoryRunRecord.layerSettle,
).pipe(
  Layer.provideMerge(FactoryRunRecord.layer.pipe(Layer.provide(FactoryFileStore.layer))),
  Layer.provide(FactoryTasks.layer.pipe(Layer.provide(FactoryTaskFiles.layer))),
  Layer.provide(FactoryObjectives.layer),
  Layer.provide(FactoryBoard.layer.pipe(Layer.provide(FactoryRunView.layer))),
  Layer.provide(FactoryChanges.layer),
  Layer.provide(FactoryBenchStore.layer),
  Layer.provideMerge(FactoryRuns.layer),
  Layer.provideMerge(ObjectiveStore.layer),
  Layer.provideMerge(FactoryRunStore.layer),
  Layer.provideMerge(FactoryDefinitions.layer),
  Layer.provideMerge(FactoryStore.layer),
  Layer.provide(VcsProcess.layer),
);
