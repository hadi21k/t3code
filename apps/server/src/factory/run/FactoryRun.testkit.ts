// @effect-diagnostics nodeBuiltinImport:off - replayed agents run git synchronously, as a scripted turn returns at once.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type FactoryMissingEvidence,
  type FactoryProcessFinding,
  type FactoryReviewFinding,
  type FactoryRisk,
  FactoryTaskId,
  ProjectId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import WorkflowsMigration from "../../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../../persistence/Migrations/119_WorkflowRunSubject.ts";
import { type AgentResult, WorkflowAgents } from "../../workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../../workflows/WorkflowEngine.ts";
import { unavailable, WorkflowForge } from "../../workflows/WorkflowForge.ts";
import * as Workflows from "../../workflows/Workflows.ts";
import * as FactoryStore from "../FactoryStore.ts";
import { cleanEntries, knowledgeBriefOf } from "../knowledge.ts";
import { coordinatorStageOf, fixerStageOf, stageLaunchOf } from "./agentProfile.ts";
import type { FixerResult } from "./brief.ts";
import type { CoordinatorMove } from "./coordinator.ts";
import * as FactoryRunStore from "./FactoryRunStore.ts";
import {
  type CheckCommandResult,
  type CiStanding,
  type CommitIdentity,
  type MergeOutcome,
  type MergePolicy,
  type PullRequestStanding,
  FactoryStepError,
  FactoryStepPort,
  type PullRequestOpened,
  type ReviewComment,
  type ReviewRecordInput,
  type RunRecordSnapshot,
  type StageLaunch,
  type WorktreeDiff,
  type WorktreeSnapshot,
} from "./FactoryStepPort.ts";
import { commitIdentityCommands, identityToSet } from "./commitIdentity.ts";
import { factoryTask } from "./factoryTask.ts";
import { revertBodyOf } from "./mergePolicy.ts";
import { applyRunOverrides, filesOf, freezeDefinition, storeFiles } from "./frozen.ts";
import type { RunOverrides } from "./FactoryStepPort.ts";
import { factoryDeniedToolNames } from "./t3ToolPolicy.ts";

export const encoder = new TextEncoder();

export const AGENT = (description: string, extra = "") =>
  `---\ndescription: ${description}\nmodel:\n  instanceId: claudeAgent\n  model: claude-sonnet-4-6\n${extra}---\n\n${description}\n`;

/** The default workflow of the plan: no gate before the pull request. */
export const DEFAULT_SETUP: Record<string, string> = {
  "factory.yaml": "format: 1\nworkflow: default\ncoordinator:\n  agent: coordinator\n",
  "workflows/default.yaml": [
    "start: specification",
    "stages:",
    "  specification:\n    kind: agent\n    title: Specification\n    agent: specification\n    next: [build]",
    "  build:\n    kind: agent\n    title: Build\n    agent: builder\n    inputs: [specification, checks, review]\n    next: [checks]",
    "  checks:\n    kind: check\n    title: Checks\n    check: project\n    next: [review, build]\n    onFail: build",
    "  review:\n    kind: agent\n    title: Review\n    agent: reviewer\n    interactionMode: plan\n    criteria: required\n    next: [pr, build]\n    onFail: build",
    "  pr:\n    kind: pr\n    title: Pull request\n    next: [build]",
    "",
  ].join("\n"),
  "agents/specification.md": AGENT("Writes the specification.", "interactionMode: plan\n"),
  "agents/builder.md": AGENT("Builds the task.", "tools: [Read, Edit, Write, Bash]\n"),
  "agents/reviewer.md": AGENT("Reviews read-only.", "interactionMode: plan\ntools: [Read, Grep]\n"),
  "agents/coordinator.md": AGENT("Picks the next stage."),
  "checks/project.yaml": "commands:\n  - name: tests\n    run: npm test\n",
};

/** The default workflow with an added gate after the specification (factory-format 3.5). */
export const GATED_SETUP: Record<string, string> = {
  ...DEFAULT_SETUP,
  "workflows/default.yaml": DEFAULT_SETUP["workflows/default.yaml"]!.replace(
    "agent: specification\n    next: [build]",
    "agent: specification\n    next: [approve]",
  ).concat(
    "  approve:\n    kind: gate\n    title: Approve the specification\n    onChanges: specification\n    next: [build]\n",
  ),
};

export type Outcome = "pass" | "fail" | "blocked";

/** One scripted stage turn: what the agent returns, or the machine killing it (D39). */
export interface Turn {
  readonly outcome?: Outcome;
  readonly summary?: string;
  readonly question?: string;
  readonly ownerReason?: string | null;
  readonly decisions?: ReadonlyArray<string>;
  /** What the stage keeps for the project's next agents (D55). */
  readonly knowledge?: ReadonlyArray<{ readonly topic: string; readonly text: string }>;
  /** A verifier's verdict per criterion (D41); AC1 follows the outcome when absent. */
  readonly verdicts?: Record<string, "pass" | "fail" | "not-verified">;
  /** Evidence files a verifier writes, as `name` or `name:AC1:screenshot`; listed but not written with `missing:`. */
  readonly files?: ReadonlyArray<string>;
  /** The task's type the stage gives (D41). */
  readonly classify?: "bug" | "feature" | "refactor" | "docs" | "config";
  /** The risk given with `classify`; low when absent. */
  readonly classifyRisk?: FactoryRisk;
  /** The turn leaves changes in the worktree it does not commit. */
  readonly uncommitted?: true;
  /** The turn commits a change, whatever its stage (a reviewer that must not, for one). */
  readonly commits?: true;
  /** The turn ends with a result that fits no schema. */
  readonly noResult?: true;
  /** A review of the whole run (D42): what it found; it passes clean when absent. */
  readonly review?: {
    readonly findings?: ReadonlyArray<FactoryReviewFinding>;
    readonly process?: ReadonlyArray<FactoryProcessFinding>;
    readonly missing?: ReadonlyArray<FactoryMissingEvidence>;
    readonly risk?: FactoryRisk;
  };
  /** The turn dies under the agent with this detail, as a killed provider process does. */
  readonly dies?: string;
  /** The server cancels the turn, as a restart does. */
  readonly cancelled?: true;
  /** The turn was stopped with this detail: a person's interrupt, or its timeout. */
  readonly stopped?: string;
}

/** A turn worked out when it runs, from the task's worktree and the brief it was given. */
export type TurnOf = (input: { readonly worktree: string; readonly prompt: string }) => Turn;

/** One check command's result, for a check run scripted command by command. */
export interface CommandScript {
  readonly name: string;
  readonly exitCode: number;
  readonly tail?: string;
}

export interface Script {
  /** Turns per stage, in order; past the end, `pass`. */
  readonly agents: Record<string, Array<Outcome | Turn | TurnOf>>;
  /** Check outcomes in order, or each command's result; past the end, `pass`. */
  readonly checks: Array<"pass" | "fail" | ReadonlyArray<CommandScript>>;
  /** The check's commands on the base commit (D39); every command passes when absent. */
  readonly baseline?: ReadonlyArray<CommandScript>;
  /** The base cannot be checked, with this error. */
  readonly baselineFails?: string;
  /** Stage turns in a real git worktree, for scenarios whose agents commit. */
  readonly git?: boolean;
  /** The instance's commit author (D39); none when absent. */
  readonly identity?: CommitIdentity | null;
  /** The coordinator's moves in order; past the end, the default next stage its brief names. */
  readonly coordinator?: Array<CoordinatorMove>;
  /** The workflow version the engine runs; the newest by default. */
  readonly version?: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  /** The project's merge settings (D48); level 1 when absent. The test may change it mid-run. */
  readonly merge?: MergePolicy;
  /** The project's checks on the commit a merge made, each command's result; all pass when absent. */
  readonly afterMerge?: ReadonlyArray<CommandScript>;
  /** A sealed instance (D37): its cap is full access. */
  readonly sealed?: boolean;
  /** The fixer's results in order; past the end, it could not fix it. */
  readonly fixer?: Array<FixerResult>;
  /** The task's files as each stage launch gets them. */
  readonly files?: Pick<StageLaunch, "attachments" | "files">;
  /** What the run record holds when a reviewer reads it; empty when absent. */
  readonly runRecord?: RunRecordSnapshot;
  /** The change as a reviewer reads it; a one-file change when absent. */
  readonly diff?: WorktreeDiff;
  /** The type the owner gave the task before it started (D41). */
  readonly ownerType?: "bug" | "feature" | "refactor" | "docs" | "config";
  /** The objective's shared context each stage launch gets, for a task of an objective (D47). */
  readonly objective?: string;
}

/** The default workflow with a verifier before and after the change (D41). */
export const VERIFIED_SETUP: Record<string, string> = {
  ...DEFAULT_SETUP,
  "workflows/default.yaml": [
    "start: reproduce",
    "stages:",
    "  reproduce:\n    kind: agent\n    title: Reproduce\n    agent: verifier\n    verify: before\n    criteria: required\n    next: [build]",
    "  build:\n    kind: agent\n    title: Build\n    agent: builder\n    inputs: [reproduce, checks, verify, review]\n    next: [checks]",
    "  checks:\n    kind: check\n    title: Checks\n    check: project\n    next: [verify, build]\n    onFail: build",
    "  verify:\n    kind: agent\n    title: Verify\n    agent: verifier\n    verify: after\n    criteria: required\n    next: [review, build]\n    onFail: build",
    "  review:\n    kind: agent\n    title: Review\n    agent: reviewer\n    interactionMode: plan\n    criteria: required\n    inputs: [verify]\n    next: [pr, build]\n    onFail: build",
    "  pr:\n    kind: pr\n    title: Pull request\n    next: [build]",
    "",
  ].join("\n"),
  "agents/verifier.md": AGENT("Runs the change as its user does."),
  "evidence.yaml":
    "rules:\n  - name: page\n    when: A change a person sees on a page\n    needs: [recording, screenshot]\n",
};

/** The verified workflow whose review reviews the whole run (D42), with models by risk. */
export const REVIEWED_SETUP: Record<string, string> = {
  ...VERIFIED_SETUP,
  "factory.yaml": [
    "format: 1",
    "workflow: default",
    "coordinator:\n  agent: coordinator",
    "review:",
    "  models:",
    "    low:\n      instanceId: claudeAgent\n      model: claude-sonnet-5-5\n      options:\n        effort: medium",
    "    medium:\n      instanceId: claudeAgent\n      model: claude-opus-5-5\n      options:\n        effort: high",
    "    high:\n      instanceId: claudeAgent\n      model: claude-opus-5-5\n      options:\n        effort: high",
    "",
  ].join("\n"),
  "workflows/default.yaml": VERIFIED_SETUP["workflows/default.yaml"]!.replace(
    "agent: reviewer\n    interactionMode: plan\n    criteria: required\n    inputs: [verify]",
    "agent: reviewer\n    review: true\n    criteria: required",
  ),
  "agents/reviewer.md": AGENT("Reviews the whole run."),
};

/** A provider instance that does not apply agent profiles, for a launch that must be refused. */
export const NO_PROFILES = "noProfiles";

/** The task worktree's commits as a test plays them: how many, and whether changes wait. */
export interface Heads {
  count: number;
  dirty: boolean;
}

/** Agents the test scripts: each turn answers at once with the next outcome for its stage. */
const scriptedAgents = (script: Script, heads: Heads) => {
  const started: Array<Parameters<WorkflowAgents["Service"]["start"]>[0]> = [];
  /** Each thread's worktree, from the launch that made it. */
  const worktreeOf = new Map<string, string>();
  let threads = 0;
  const hold = { stage: null as string | null };
  const moves = [...(script.coordinator ?? [])];
  // Copied, so one script can run more than once.
  const queues = Object.fromEntries(
    Object.entries(script.agents).map(([stage, turns]) => [stage, [...turns]]),
  );
  const fixes = [...(script.fixer ?? [])];
  const threadOf = new Map<string, string>();
  const service = WorkflowAgents.of({
    start: (input) =>
      Effect.sync(() => {
        started.push(input);
        const threadId = input.thread ?? `thread-${++threads}`;
        threadOf.set(input.key, threadId);
        const workspace = input.launch?.workspace;
        if (workspace?.type === "existing_worktree") {
          worktreeOf.set(threadId, workspace.worktreePath);
        }
        return { threadId, turnId: input.key };
      }),
    result: (turn) =>
      Effect.suspend(() => {
        const step = turn.turnId.split("/")[1] ?? "";
        if (step.startsWith("fixer:")) {
          const output: FixerResult = fixes.shift() ?? {
            outcome: "failed",
            cause: "Nothing found",
            summary: "",
            ownerReason: null,
            question: null,
          };
          return Effect.succeed<AgentResult>({
            ending: "completed",
            detail: "",
            reply: "",
            output: output as never,
          });
        }
        if (step.startsWith("coordinator:")) {
          const brief = started.find((start) => start.key === turn.turnId)?.prompt ?? "";
          const fallback = /Default next stage: `([^`]+)`/.exec(brief)?.[1] ?? null;
          const output: CoordinatorMove = moves.shift() ?? {
            kind: "run",
            stage: fallback,
            brief: "",
            reason: "The default next stage.",
          };
          return Effect.succeed<AgentResult>({
            ending: "completed",
            detail: "",
            reply: "",
            output: output as never,
          });
        }
        const stage = step.split(":")[1] ?? "";
        if (hold.stage === stage) return Effect.never;
        const queue = queues[stage] ?? [];
        const entry = queue.shift() ?? "pass";
        const prompt = started.find((start) => start.key === turn.turnId)?.prompt ?? "";
        const scripted: Turn =
          typeof entry === "string"
            ? { outcome: entry }
            : typeof entry === "function"
              ? entry({ worktree: worktreeOf.get(turn.threadId) ?? "", prompt })
              : entry;
        if (scripted.stopped !== undefined) {
          return Effect.succeed<AgentResult>({
            ending: "stopped",
            detail: scripted.stopped,
            reply: "",
          });
        }
        if (scripted.cancelled === true) {
          return Effect.succeed<AgentResult>({ ending: "stopped", detail: "cancelled", reply: "" });
        }
        if (scripted.dies !== undefined) {
          return Effect.succeed<AgentResult>({
            ending: "failed",
            detail: scripted.dies,
            reply: "",
          });
        }
        const outcome = scripted.outcome ?? "pass";
        // The engine's own record of commits: a Build turn commits, unless it leaves its changes.
        if (stage === "build" && outcome === "pass") {
          if (scripted.uncommitted === true) heads.dirty = true;
          else {
            heads.count += 1;
            heads.dirty = false;
          }
        }
        if (scripted.commits === true && stage !== "build") {
          heads.count += 1;
          heads.dirty = false;
        }
        const classification =
          scripted.classify === undefined
            ? {}
            : {
                classification: {
                  type: scripted.classify,
                  risk: scripted.classifyRisk ?? "low",
                  reason: `It is a ${scripted.classify}.`,
                },
              };
        if (scripted.noResult === true) {
          return Effect.succeed<AgentResult>({
            ending: "completed",
            detail: "",
            reply: "",
            output: {} as never,
          });
        }
        if (stage === "bench-reference") {
          return Effect.succeed<AgentResult>({
            ending: "completed",
            detail: "",
            reply: "",
            output: {
              verdict: outcome === "pass" ? "pass" : "fail",
              summary: scripted.summary ?? `reference ${outcome}`,
              criteria: [
                { id: "AC1", verdict: outcome === "pass" ? "pass" : "fail", evidence: "ran it" },
              ],
            } as never,
          });
        }
        const reviewFolder = /that bears on your verdict as files in (\S+) and/.exec(prompt)?.[1];
        if (reviewFolder !== undefined) {
          const verdicts = scripted.verdicts ?? { AC1: outcome === "pass" ? "pass" : "fail" };
          NodeFS.writeFileSync(`${reviewFolder}/tests.txt`, "12 passed");
          return Effect.succeed<AgentResult>({
            ending: "completed",
            detail: "",
            reply: "",
            output: {
              outcome,
              summary: scripted.summary ?? `${stage} ${outcome}`,
              criteria: Object.entries(verdicts).map(([id, verdict]) => ({
                id,
                verdict,
                evidence: `the review saw ${verdict}`,
              })),
              findings: scripted.review?.findings ?? [],
              process: scripted.review?.process ?? [],
              missingEvidence: scripted.review?.missing ?? [],
              risk: { rating: scripted.review?.risk ?? "low", reasons: ["A small change."] },
              evidence: [
                { file: "tests.txt", kind: "test-report", criterion: "AC1", note: "12 passed" },
              ],
              question: outcome === "blocked" ? (scripted.question ?? "Which currency?") : null,
              ...(scripted.decisions === undefined ? {} : { decisions: scripted.decisions }),
            } as never,
          });
        }
        const folder = /Save every piece of evidence as a file in (\S+) and/.exec(prompt)?.[1];
        if (folder !== undefined) {
          const verdicts = scripted.verdicts ?? {
            AC1: outcome === "pass" ? "pass" : "fail",
          };
          const files = (scripted.files ?? ["ac1.png:AC1:screenshot"]).map((entry) => {
            const [name = "", criterion = null, kind = "screenshot"] = entry.split(":");
            const missing = name.startsWith("missing");
            if (!missing) NodeFS.writeFileSync(`${folder}/${name}`, `evidence ${name}`);
            return { file: name, kind, criterion, note: `What ${name} shows` };
          });
          return Effect.succeed<AgentResult>({
            ending: "completed",
            detail: "",
            reply: "",
            output: {
              outcome,
              summary: scripted.summary ?? `${stage} ${outcome}`,
              check: "Open the export page and press Export; a CSV downloads.",
              criteria: Object.entries(verdicts).map(([id, verdict]) => ({
                id,
                verdict,
                method: "browser walk",
                evidence: `${stage} saw ${verdict}`,
              })),
              evidence: files,
              findings: [],
              question: null,
              ...classification,
            } as never,
          });
        }
        const output = {
          ...classification,
          outcome,
          summary: scripted.summary ?? `${stage} ${outcome}`,
          criteria: [
            {
              id: "AC1",
              verdict: outcome === "pass" ? "pass" : "fail",
              evidence: `${stage} looked`,
            },
          ],
          findings: outcome === "fail" ? [`${stage} found a problem`] : [],
          question: outcome === "blocked" ? (scripted.question ?? "Which currency?") : null,
          ...(scripted.ownerReason === undefined ? {} : { ownerReason: scripted.ownerReason }),
          ...(scripted.decisions === undefined ? {} : { decisions: scripted.decisions }),
          ...(scripted.knowledge === undefined ? {} : { knowledge: scripted.knowledge }),
        };
        return Effect.succeed<AgentResult>({
          ending: "completed",
          detail: "",
          reply: "",
          output: output as never,
        });
      }),
    interrupt: () => Effect.succeed("stopped" as const),
  });
  return { service, started, hold, threadOf, worktreeOf };
};

/** The forge a test plays: pull requests it opens, comments and merges by hand. */
const testForge = () => {
  const pullRequests: Array<{
    number: number;
    url: string;
    state: "open" | "merged" | "closed";
    pushes: number;
    comments: Array<ReviewComment>;
    actions: Array<string>;
    /** The body as last opened or pushed. */
    body: string;
    /** The images uploaded with the body (D41). */
    images?: Array<string>;
    /** The commit its branch carries, as the run last pushed it. */
    head?: string;
    /** CI on its head; none when absent (D48). */
    ci?: CiStanding["state"];
    /** What the repository's rules say of merging it; allowed when absent. */
    protection?: PullRequestStanding["protection"];
    mergeCommit?: string | null;
    /** Files it changes that define the repository's CI. */
    ciFiles?: Array<string>;
    /** The pull request this one reverts. */
    reverts?: number;
  }> = [];
  /** Logins without write access to the repository. */
  const readers: Array<string> = [];
  /** CI on base branch commits after a merge, by commit; none when absent (D48). */
  const baseCi: Record<string, CiStanding["state"]> = {};
  /** A merge the forge refuses, with this reason, while set. */
  const refuse = { reason: null as string | null };
  /** The forge takes a merge into its queue instead of merging, while set. */
  const queue = { on: false };
  /** Reading a pull request's standing fails, while set. */
  const unreadable = { on: false };
  return { pullRequests, readers, baseCi, refuse, queue, unreadable };
};

const commandResult = (command: CommandScript): CheckCommandResult => ({
  name: command.name,
  required: true,
  exitCode: command.exitCode,
  durationMs: 10,
  logPath: `/logs/${command.name}.log`,
  tail: command.tail ?? (command.exitCode === 0 ? "ok" : "2 failed"),
});

/** Git that reads no machine or user config, as on an instance where nobody set an identity. */
export const bareGit = (
  args: ReadonlyArray<string>,
  cwd: string,
  /** Such as `GIT_COMMITTER_DATE`, for a history at known times. */
  extra: Record<string, string> = {},
) =>
  NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      ...extra,
    },
  });

/** A real repository and the task's worktree in it, with no commit identity of its own. */
const gitWorktree = (home: string, branch: string) => {
  const repo = `${home}/repo`;
  const target = `${home}/worktrees/${branch.replaceAll("/", "-")}`;
  if (NodeFS.existsSync(`${target}/.git`)) return target;
  NodeFS.mkdirSync(repo, { recursive: true });
  bareGit(["init", "-q", "-b", "main"], repo);
  bareGit(
    [
      "-c",
      "user.name=seed",
      "-c",
      "user.email=seed@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "base",
    ],
    repo,
  );
  bareGit(["worktree", "add", "-q", "-b", branch, target, "main"], repo);
  return target;
};

export const setup = Effect.fn("setup")(function* (files: Record<string, string>, script: Script) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-run-" });
  const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
    ),
    database,
  );
  const stores = FactoryRunStore.layer.pipe(
    Layer.provideMerge(FactoryStore.layer),
    Layer.provideMerge(database),
  );
  const factoryFiles = Object.entries(files).map(([filePath, text]) => ({
    path: filePath,
    bytes: encoder.encode(text),
  }));
  const definition = freezeDefinition(factoryFiles);
  const heads: Heads = { count: 1, dirty: false };
  const agents = scriptedAgents(script, heads);
  const forge = testForge();
  const approvedCommands = { hash: null as string | null };
  const checks = [...script.checks];
  const baselineRuns = { count: 0 };
  const followUps: Array<{ name: string; baseCommit: string; tail: string }> = [];
  /** What the run asked of the task's container: `enter:<stage>`, `pause`, `remove`. */
  const containerCalls: Array<string> = [];
  /** Each launch's stage, role and the task risk the model was chosen for. */
  const launches: Array<{
    readonly stage: string;
    readonly role: string;
    readonly risk: string | null;
  }> = [];
  /** The snapshots a stage that may not change the worktree was put back to. */
  const restored: Array<WorktreeSnapshot> = [];
  /** The reviews kept, as the port was given them. */
  const reviews: Array<ReviewRecordInput & { readonly step: string }> = [];
  /** The project's merge settings as the run reads them at each look (D48). */
  const mergePolicy: { level: MergePolicy["level"]; allowRisks: MergePolicy["allowRisks"] } = {
    level: script.merge?.level ?? 1,
    allowRisks: script.merge?.allowRisks ?? [],
  };
  /** The base commits the project's checks ran on after a merge. */
  const afterMergeRuns: Array<string> = [];

  const port = Layer.effect(
    FactoryStepPort,
    Effect.gen(function* () {
      const runs = yield* FactoryRunStore.FactoryRunStore;
      const store = yield* FactoryStore.FactoryStore;
      return FactoryStepPort.of({
        definition: (p) =>
          runs.definitionFiles(ProjectId.make(p.projectId), p.definitionHash).pipe(
            Effect.map((stored) =>
              applyRunOverrides(freezeDefinition(filesOf(Option.getOrThrow(stored))), p.overrides),
            ),
            Effect.orDie,
          ),
        setup: (p) =>
          Effect.succeed({
            key: "SF-1",
            number: 1,
            title: "Export as CSV",
            description: "Add an export button.",
            criteria: [{ id: "AC1", text: "The button downloads a CSV." }],
            baseBranch: "main",
            branch: `factory/sf-1-a${p.attempt}`,
            cap: script.sealed === true ? "full-access" : "auto",
            poolSize: 1,
            enabledGates: [],
            commandsApproved: approvedCommands.hash === definition.commandsHash,
            sealed: script.sealed === true,
            context: [],
            lookEvery: "1 minute",
            commitIdentity: script.identity ?? null,
          }),
        event: (p, runId, step, write) =>
          runs
            .appendEvent(FactoryTaskId.make(p.taskId), runId, {
              ...write,
              dedupeKey: `run:${runId}:${step}`,
            })
            .pipe(Effect.asVoid, Effect.orDie),
        launch: (p, frozen, stage, _setup, role = "stage", options) =>
          Effect.gen(function* () {
            launches.push({ stage, role, risk: options?.risk ?? null });
            const knowledge =
              role === "coordinator"
                ? null
                : knowledgeBriefOf(
                    yield* store.receiveKnowledge(ProjectId.make(p.projectId)).pipe(Effect.orDie),
                  );
            return {
              ...(role === "coordinator" ? {} : (script.files ?? {})),
              ...(knowledge === null ? {} : { knowledge }),
              ...(role === "coordinator" || script.objective === undefined
                ? {}
                : { objective: script.objective }),
              ...stageLaunchOf({
                definition: frozen,
                stage:
                  role === "coordinator"
                    ? coordinatorStageOf(frozen)
                    : role === "fixer"
                      ? fixerStageOf(
                          frozen,
                          frozen.stages.find((entry) => entry.name === stage)!,
                        )
                      : frozen.stages.find((entry) => entry.name === stage)!,
                pluginDir: null,
                role,
                risk: options?.risk ?? null,
                local: p.bench !== undefined,
                instance: {
                  cap: script.sealed === true ? "full-access" : "auto",
                  mcpServers: ["docs"],
                  supportsProfiles: (instanceId) => instanceId !== NO_PROFILES,
                  deniedTools: factoryDeniedToolNames(),
                },
              }),
            };
          }),
        saveKnowledge: (p, _runId, _step, input) =>
          store
            .saveKnowledge({
              projectId: ProjectId.make(p.projectId),
              entries: cleanEntries(input.entries),
              source: { kind: "agent", task: input.task, stage: input.stage },
            })
            .pipe(Effect.asVoid, Effect.orDie),
        prepareWorktree: (_p, setup) =>
          script.git === true
            ? Effect.sync(() => gitWorktree(home, setup.branch))
            : Effect.succeed(`/worktrees/${setup.branch}`),
        identify: (worktree, identity) =>
          Effect.sync(() => {
            if (script.git !== true) return;
            const chosen = identityToSet(identity, {
              name: bareGit(["config", "user.name"], worktree).stdout.trim(),
              email: bareGit(["config", "user.email"], worktree).stdout.trim(),
            });
            if (chosen === null) return;
            for (const args of commitIdentityCommands(chosen)) bareGit(args, worktree);
          }),
        recordStage: (p, runId, step, record) =>
          runs
            .recordStage(
              FactoryTaskId.make(p.taskId),
              runId,
              step,
              record,
              "2026-01-01T00:00:00.000Z",
            )
            .pipe(Effect.orDie),
        runChecks: () =>
          Effect.sync(() => {
            const next = checks.shift() ?? "pass";
            const commands = (
              typeof next === "string"
                ? [{ name: "tests", exitCode: next === "pass" ? 0 : 1 }]
                : next
            ).map(commandResult);
            return {
              outcome: commands.every((command) => command.exitCode === 0)
                ? ("pass" as const)
                : ("fail" as const),
              commands,
            };
          }),
        baselineChecks: () =>
          script.baselineFails !== undefined
            ? Effect.fail(
                new FactoryStepError({
                  operation: "find the base commit",
                  detail: script.baselineFails,
                }),
              )
            : Effect.sync(() => {
                baselineRuns.count += 1;
                return {
                  commit: "b45e0000c0ffee",
                  commands: (script.baseline ?? [{ name: "tests", exitCode: 0 }]).map(
                    commandResult,
                  ),
                };
              }),
        checksAt: (_p, _runId, _worktree, _check, _definition, _baseBranch, commit) =>
          Effect.sync(() => {
            afterMergeRuns.push(commit);
            return {
              commit,
              commands: (script.afterMerge ?? [{ name: "tests", exitCode: 0 }]).map(commandResult),
            };
          }),
        mergePolicy: () => Effect.sync(() => ({ ...mergePolicy })),
        standing: (_p, pullRequest) =>
          Effect.suspend(() =>
            forge.unreadable.on
              ? Effect.fail(
                  new FactoryStepError({
                    operation: "read the pull request",
                    detail: "unreadable",
                  }),
                )
              : Effect.void,
          ).pipe(
            Effect.andThen(
              Effect.sync((): PullRequestStanding => {
                const found = forge.pullRequests.find((pr) => pr.url === pullRequest.url)!;
                return {
                  state: found.state,
                  head: found.head ?? null,
                  ci: { state: found.ci ?? "none", names: found.ci === "failed" ? ["build"] : [] },
                  protection: found.protection ?? "allowed",
                  mergeCommit: found.mergeCommit ?? null,
                  ciFiles: found.ciFiles ?? [],
                  at: "2026-12-01T10:00:00.000Z",
                };
              }),
            ),
          ),
        merge: (_p, pullRequest, commit) =>
          Effect.sync((): MergeOutcome => {
            const found = forge.pullRequests.find((pr) => pr.url === pullRequest.url)!;
            found.actions.push(`merge${commit === null ? "" : `:${commit}`}`);
            if (forge.refuse.reason !== null) return { merged: false, detail: forge.refuse.reason };
            // As the real forge, the branch rules are read again at the merge itself.
            if ((found.protection ?? "allowed") !== "allowed") {
              return { merged: false, detail: `branch rules: ${found.protection}` };
            }
            if (commit !== null && found.head !== commit) {
              return { merged: false, detail: "the head moved" };
            }
            if (forge.queue.on) {
              return { merged: false, detail: "the forge took the merge", queued: true };
            }
            found.state = "merged";
            found.mergeCommit = `m${found.number}`;
            return { merged: true, commit: found.mergeCommit };
          }),
        baseCi: (_p, _pullRequest, commit) =>
          Effect.sync((): CiStanding => ({
            state: forge.baseCi[commit] ?? "none",
            names: forge.baseCi[commit] === "failed" ? ["build"] : [],
          })),
        revert: (_p, pullRequest, why) =>
          Effect.sync((): PullRequestOpened => {
            const found = forge.pullRequests.find((pr) => pr.url === pullRequest.url)!;
            const number = forge.pullRequests.length + 7;
            const url = `https://forge.invalid/pull/${number}`;
            forge.pullRequests.push({
              number,
              url,
              state: "open",
              pushes: 1,
              comments: [],
              actions: [`open:Revert #${found.number}`],
              body: revertBodyOf(found.number, why),
              reverts: found.number,
            });
            return { number, url, commit: null, pushed: true };
          }),
        followUp: (_p, input) =>
          Effect.sync(() => {
            followUps.push(input);
            return `SF-${followUps.length + 1}`;
          }),
        approval: (runId, question) =>
          runs.approval(runId, question).pipe(
            Effect.map((row) =>
              Option.match(row, {
                onNone: () => null,
                onSome: (found) => ({
                  decision: found.decision,
                  comment: found.comment,
                  by: found.label,
                }),
              }),
            ),
            Effect.orDie,
          ),
        openPullRequest: (_p, _runId, input) =>
          Effect.sync((): PullRequestOpened => {
            const open = forge.pullRequests.find((pr) => pr.state === "open");
            if (open !== undefined) {
              open.pushes += 1;
              open.body = input.body;
              open.head = `c${heads.count}`;
              return {
                number: open.number,
                url: open.url,
                commit: `c${open.pushes}`,
                pushed: true,
              };
            }
            const number = forge.pullRequests.length + 7;
            forge.pullRequests.push({
              number,
              url: `https://forge.invalid/pull/${number}`,
              state: "open",
              pushes: 1,
              comments: [],
              actions: [`open:${input.title}`],
              body: input.body,
              head: `c${heads.count}`,
            });
            return {
              number,
              url: `https://forge.invalid/pull/${number}`,
              commit: "c1",
              pushed: true,
            };
          }),
        lookPullRequest: (_p, pullRequest, seen) =>
          Effect.sync(() => {
            const found = forge.pullRequests.find((pr) => pr.url === pullRequest.url)!;
            const fresh = found.comments.filter((comment) => !seen.includes(comment.id));
            const outside = (comment: ReviewComment) =>
              comment.author === null || forge.readers.includes(comment.author);
            return {
              state: found.state,
              comments: fresh.filter((comment) => !outside(comment)),
              outside: fresh.filter(outside),
            };
          }),
        runEnded: () =>
          Effect.sync(() => {
            containerCalls.push("remove");
          }),
        isolate: (_p, _runId, stage, kind) =>
          Effect.sync(() => {
            containerCalls.push(kind === "agent" ? `enter:${stage}` : `enter:${kind}:${stage}`);
            return true;
          }),
        pause: () =>
          Effect.sync(() => {
            containerCalls.push("pause");
          }),
        taskClass: (p) => runs.taskClass(FactoryTaskId.make(p.taskId)).pipe(Effect.orDie),
        classify: (p, runId, step, input) =>
          runs
            .classify(FactoryTaskId.make(p.taskId), runId, input, `run:${runId}:${step}`)
            .pipe(Effect.orDie),
        head: () =>
          Effect.sync(() => ({
            commit: `c${heads.count}`,
            dirty: heads.dirty,
            changes: heads.dirty ? ["?? export.csv"] : [],
          })),
        commitWork: () =>
          Effect.sync(() => {
            heads.count += 1;
            heads.dirty = false;
            return `c${heads.count}`;
          }),
        evidenceFolder: (_p, runId, step) =>
          Effect.sync(() => {
            const folder = `${home}/evidence/${runId}/${step}`;
            NodeFS.mkdirSync(folder, { recursive: true });
            return folder;
          }),
        keepEvidence: (p, runId, step, input) =>
          Effect.gen(function* () {
            const present = input.items.filter((item) =>
              NodeFS.existsSync(`${input.folder}/${item.file}`),
            );
            const verdictOf = new Map(input.verdicts.map((entry) => [entry.id, entry]));
            yield* runs
              .insertEvidence(
                FactoryTaskId.make(p.taskId),
                runId,
                present.map((item, index) => ({
                  id: `${runId}:${step}:${index}`,
                  stepName: step,
                  stage: input.stage,
                  agent: input.agent,
                  phase: input.phase,
                  commit: input.commit,
                  kind: item.kind,
                  file: `${input.folder}/${item.file}`,
                  name: item.file,
                  criterion: item.criterion,
                  verdict:
                    item.criterion === null
                      ? null
                      : (verdictOf.get(item.criterion)?.verdict ?? null),
                  method: null,
                  note: item.note,
                  threadId: input.threadId,
                })),
                {
                  kind: "evidence.kept",
                  actor: "agent",
                  data: { stage: input.stage, phase: input.phase, commit: input.commit },
                  dedupeKey: `run:${runId}:${step}`,
                },
              )
              .pipe(Effect.orDie);
            return present.map((item) => ({
              criterion: item.criterion,
              kind: item.kind,
              path: `${input.folder}/${item.file}`,
              name: item.file,
            }));
          }),
        markStale: (p, runId, commit) =>
          runs.markStale(FactoryTaskId.make(p.taskId), runId, commit).pipe(Effect.orDie),
        runRecord: () =>
          Effect.succeed(script.runRecord ?? { stages: [], checks: [], evidence: [], waits: [] }),
        diff: () =>
          Effect.succeed(
            script.diff ?? {
              base: "base",
              stat: "1 file changed",
              patch: "diff --git a/x b/x",
              truncated: false,
            },
          ),
        snapshot: () =>
          Effect.sync(() => ({
            commit: `c${heads.count}`,
            branch: "factory/task",
            tree: `t${heads.count}${heads.dirty ? "+changes" : ""}`,
            stash: heads.dirty ? `s${heads.count}` : null,
            untracked: [],
          })),
        restore: (_p, _worktree, snapshot) =>
          Effect.sync(() => {
            restored.push(snapshot);
            heads.count = Number(snapshot.commit.slice(1));
            heads.dirty = snapshot.stash !== null;
          }),
        recordReview: (p, runId, step, review) =>
          runs
            .insertReview(
              FactoryTaskId.make(p.taskId),
              runId,
              { ...review, step },
              {
                kind: "review.finished",
                actor: "agent",
                data: { stage: review.stage, route: review.route, risk: review.risk },
                dedupeKey: `run:${runId}:${step}`,
              },
            )
            .pipe(
              Effect.tap(() => Effect.sync(() => void reviews.push({ ...review, step }))),
              Effect.orDie,
            ),
        benchKey: (caseId) => runs.benchKey(caseId).pipe(Effect.orDie),
        benchAttached: (p, runId) =>
          p.bench === undefined
            ? Effect.void
            : runs
                .benchAttached(FactoryTaskId.make(p.taskId), p.attempt, p.bench.attemptId, runId)
                .pipe(Effect.orDie),
        describePullRequest: (_p, pullRequest, body, images) =>
          Effect.sync(() => {
            const found = forge.pullRequests.find((pr) => pr.url === pullRequest.url);
            if (found === undefined) return;
            found.body = body;
            found.images = images.map((image) => image.name);
          }),
      });
    }),
  ).pipe(Layer.provide(stores));

  const clock = yield* Latch.make(true);
  const boot = <A, E>(
    use: Effect.Effect<
      A,
      E,
      | Workflows.Workflows
      | FactoryRunStore.FactoryRunStore
      | FactoryStore.FactoryStore
      | SqlClient.SqlClient
    >,
  ) =>
    Effect.gen(function* () {
      const built = yield* Layer.build(port);
      const engine = WorkflowEngine.layer([
        factoryTask(Context.get(built, FactoryStepPort), script.version ?? 8),
      ]).pipe(
        Layer.provide(Layer.succeed(WorkflowAgents, agents.service)),
        Layer.provide(Layer.succeed(WorkflowForge, unavailable)),
        Layer.provide(database),
        Layer.provide(NodeCrypto.layer),
      );
      return yield* Effect.raceFirst(
        Effect.scoped(Effect.provide(use, Layer.mergeAll(engine, stores))),
        Effect.forever(Effect.andThen(clock.await, TestClock.adjust("1 second"))),
      );
    }).pipe(Effect.scoped);

  /** The instance's overrides a start reads, as `FactoryRuns` takes them at that moment. */
  const startOverrides: { value: RunOverrides | undefined } = { value: undefined };
  /** Starts the task as a benchmark's run of a case whose saved check is `checks` (D44). */
  const startBench: { value: { readonly checks: ReadonlyArray<string> } | undefined } = {
    value: undefined,
  };
  /** A Ready task on a project with a factory, started under the setup's version. */
  const startTask = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runs = yield* FactoryRunStore.FactoryRunStore;
    const store = yield* FactoryStore.FactoryStore;
    yield* store.ready;
    const at = "2026-01-01T00:00:00.000Z";
    yield* sql`INSERT OR IGNORE INTO factory_projects (project_id, task_prefix, created_at, updated_at) VALUES ('project-1', 'SF', ${at}, ${at})`;
    yield* sql`INSERT OR IGNORE INTO factory_definition_versions (project_id, hash, ordinal, format, dirty, content_json, commands_hash, created_at) VALUES ('project-1', ${definition.hash}, 1, 1, 0, '{}', ${definition.commandsHash}, ${at})`;
    yield* sql`INSERT INTO factory_tasks (task_id, project_id, number, title, description, priority, repository, base_branch, state, ready_at, created_at, updated_at) VALUES ('task-1', 'project-1', 1, 'Export as CSV', '', 'normal', 'shop', 'main', 'ready', ${at}, ${at}, ${at})`;
    if (startBench.value !== undefined) {
      yield* sql`UPDATE factory_tasks SET bench_attempt_id = 'attempt-1' WHERE task_id = 'task-1'`;
      // @effect-diagnostics-next-line globalJsonInEffect:off
      yield* sql`INSERT INTO factory_bench_cases (case_id, project_id, kind, title, description, criteria_json, base_branch, checks_json, created_at) VALUES ('case-1', 'project-1', 'task', 'Export as CSV', '', '[]', 'main', ${JSON.stringify(startBench.value.checks)}, ${at})`;
      yield* sql`INSERT INTO factory_bench_runs (bench_id, project_id, kind, candidate_json, production_hash, candidate_hash, cases_json, repeats, status, actor, created_at) VALUES ('bench-1', 'project-1', 'candidate', '{}', ${definition.hash}, ${definition.hash}, '["case-1"]', 3, 'running', 'owner', ${at})`;
      yield* sql`INSERT INTO factory_bench_attempts (attempt_id, bench_id, case_id, side, repeat, task_id, status) VALUES ('attempt-1', 'bench-1', 'case-1', 'candidate', 1, 'task-1', 'running')`;
    }
    if (script.ownerType !== undefined) {
      yield* sql`UPDATE factory_tasks SET task_type = ${script.ownerType}, task_type_by = 'owner', task_type_reason = '' WHERE task_id = 'task-1'`;
    }
    const started = Option.getOrThrow(
      yield* runs.startTask(
        FactoryTaskId.make("task-1"),
        definition.hash,
        storeFiles(factoryFiles),
      ),
    );
    const workflows = yield* Workflows.Workflows;
    const { runId } = yield* workflows.start(
      "factory-task",
      {
        taskId: "task-1",
        projectId: "project-1",
        attempt: started.attempt,
        definitionHash: definition.hash,
        ...(startOverrides.value === undefined ? {} : { overrides: startOverrides.value }),
        ...(startBench.value === undefined
          ? {}
          : {
              bench: {
                attemptId: "attempt-1",
                caseId: "case-1",
                gradeHash: definition.hash,
                kind: "task" as const,
              },
            }),
      },
      { idempotencyKey: `factory-task:task-1:${started.attempt}` },
    );
    yield* runs.setRunId(FactoryTaskId.make("task-1"), started.attempt, runId);
    return runId;
  });

  const eventKinds = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql<{
      readonly kind: string;
    }>`SELECT kind FROM factory_task_events WHERE task_id = 'task-1' ORDER BY seq`).map(
      (row) => row.kind,
    );
  });

  /** The owner's answer through the factory: its approval row, then the engine's question. */
  const ownerAnswers = (
    runId: string,
    question: string,
    decision: "approve" | "request-changes" | "reject" | "retry" | "answer",
    comment: string | null = null,
  ) =>
    Effect.gen(function* () {
      const runs = yield* FactoryRunStore.FactoryRunStore;
      const workflows = yield* Workflows.Workflows;
      yield* runs.insertApproval(
        {
          taskId: FactoryTaskId.make("task-1"),
          runId,
          question,
          kind: question.startsWith("gate")
            ? "gate"
            : question.startsWith("commands")
              ? "commands"
              : question.startsWith("question")
                ? "question"
                : "budget",
          stage: null,
          iteration: 1,
          decision,
          comment,
          sessionId: "session-1",
          label: "you",
          requestId: `answer:${question}`,
        },
        {
          kind: "approval.decided",
          actor: "owner",
          data: { question, decision, comment, by: "you" },
          dedupeKey: `cmd:answer:${question}`,
        },
        ProjectId.make("project-1"),
      );
      yield* workflows.answer(
        runId,
        question,
        { choice: decision, ...(comment === null ? {} : { reason: comment }) },
        { label: "you", sessionId: "session-1" },
      );
    });

  const waiting = (runId: string, detail: string) =>
    Effect.flatMap(Workflows.Workflows, (workflows) =>
      workflows.waitFor(runId, (run) => run.status === "waiting" && run.detail === detail),
    );

  return {
    boot,
    startTask,
    eventKinds,
    ownerAnswers,
    waiting,
    agents,
    forge,
    definition,
    approvedCommands,
    clock,
    startOverrides,
    startBench,
    baselineRuns,
    followUps,
    containerCalls,
    launches,
    restored,
    reviews,
    mergePolicy,
    afterMergeRuns,
    home,
  };
});

export const run = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | import("effect/Scope").Scope>,
) => effect.pipe(Effect.provide(NodeServices.layer), Effect.scoped);
