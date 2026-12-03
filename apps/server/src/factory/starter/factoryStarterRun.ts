/**
 * Drafts a project's starter setup from what the project says about itself (D55): its CI
 * workflows, build files and guides are read on its base branch, an agent drafts the checks and
 * the files every brief carries, each check is tried once on the base branch, and only the ones
 * that pass are offered, each with where it came from.
 */

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { isFactoryDockerImage } from "@t3tools/shared/factorySetupFile";

import { step, within, workflow } from "../../workflows/workflow.ts";
import type { AgentModel } from "../../workflows/WorkflowAgents.ts";
import { agent, ask } from "../../workflows/workflowAgent.ts";
import type { StarterChecks } from "../factoryStarter.ts";
import { MAX_CHECK_RUN, runnableOn } from "./draftChecks.ts";
import type { FactoryStepError } from "../run/FactoryStepPort.ts";
import { factoryDeniedToolNames } from "../run/t3ToolPolicy.ts";

export const FACTORY_STARTER_WORKFLOW = "factory-starter";
/** The question a starter asks before it tries commands on an instance that is not sealed. */
export const STARTER_QUESTION = "commands";

export const StarterPayload = Schema.Struct({ projectId: Schema.String });
export type StarterPayload = typeof StarterPayload.Type;

/** A check before it is tried: the project's own command, and what it needs to run. */
export interface StarterCandidate {
  readonly name: string;
  readonly run: string;
  readonly timeout: string;
  readonly source: string;
  /** The program it needs, or null when a shell is enough. */
  readonly tool: string | null;
  /** The image with that program, for an instance without it. */
  readonly image: string | null;
  readonly required?: false;
  readonly env?: Readonly<Record<string, string>>;
}

export interface StarterPrepared {
  /** The base branch's checkout the checks are tried in. */
  readonly folder: string;
  /** The branch and commit, as people read it: `main at 1a2b3c4`. */
  readonly base: string;
  /** What the starter read, for the drafting agent: names at the root and files' text. */
  readonly rootNames: ReadonlyArray<string>;
  readonly texts: ReadonlyArray<readonly [string, string]>;
  /** The checks the project's files name, before an agent looks. */
  readonly drafted: ReadonlyArray<StarterCandidate>;
  /**
   * The draft stands as it is: a JavaScript project's package.json scripts, which the starter
   * has always offered (D55). The agent then only picks the files every brief carries.
   */
  readonly keepDraft: boolean;
  /** Root files fit for every brief: agent guides, the README, contributing notes. */
  readonly guides: ReadonlyArray<string>;
  /** The programs this instance has, and whether it has Docker for the rest (D37). */
  readonly tools: ReadonlyArray<string>;
  readonly docker: boolean;
  /**
   * The instance is sealed (D37): the checks are tried as drafted. Otherwise the owner approves
   * their exact text first, as every check command on such an instance (ADR 0014).
   */
  readonly sealed: boolean;
  /** The model that drafts; null when the instance has none that can, and the draft stands. */
  readonly model: AgentModel | null;
}

/** The text a check runs as, and the one that runs instead when it fails: what the owner sees. */
export interface StarterCommandText {
  readonly name: string;
  readonly run: string;
  readonly fallback?: string;
  readonly source: string;
}

export interface StarterTried {
  readonly name: string;
  readonly passed: boolean;
  /** False when it could not run here at all: its tool is missing and there is no image for it. */
  readonly ran: boolean;
  /** The command as the instance ran it, Docker included. */
  readonly run: string;
  /** Why it failed, in one line. */
  readonly why: string;
}

/** What the drafting agent returns. */
export const StarterDraft = Schema.Struct({
  checks: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      run: Schema.String,
      source: Schema.String,
      tool: Schema.NullOr(Schema.String),
      image: Schema.NullOr(Schema.String),
      timeout: Schema.optional(Schema.String),
    }),
  ),
  context: Schema.Array(Schema.String),
  summary: Schema.String,
});
export type StarterDraft = typeof StarterDraft.Type;

export class FactoryStarterPort extends Context.Service<
  FactoryStarterPort,
  {
    /** Checks out the base branch and reads the project's files there. */
    readonly prepare: (
      p: StarterPayload,
      runId: string,
    ) => Effect.Effect<StarterPrepared, FactoryStepError>;
    /** Runs each check once in the checkout, in order, exactly as the owner was shown it. */
    readonly tryChecks: (
      p: StarterPayload,
      runId: string,
      prepared: StarterPrepared,
      checks: ReadonlyArray<StarterCandidate>,
      texts: ReadonlyArray<StarterCommandText>,
    ) => Effect.Effect<ReadonlyArray<StarterTried>, FactoryStepError>;
    /**
     * Records where the draft stands for the Setup page: commands waiting for the owner's
     * approval, drafting again after the answer, or failed with the reason.
     */
    readonly awaiting: (
      p: StarterPayload,
      runId: string,
      change:
        | {
            readonly commands: ReadonlyArray<{
              readonly name: string;
              readonly run: string;
              readonly fallback?: string;
              readonly source: string;
            }>;
          }
        | "resumed"
        | { readonly failed: string },
    ) => Effect.Effect<void, FactoryStepError>;
    /** Stores the starter setup with the checks that passed. */
    readonly write: (
      p: StarterPayload,
      runId: string,
      input: { readonly checks: StarterChecks; readonly context: ReadonlyArray<string> },
    ) => Effect.Effect<void, FactoryStepError>;
    /** Removes the checkout and records how the draft ended. */
    readonly finish: (
      p: StarterPayload,
      end: { readonly id: string; readonly outcome: string; readonly reason: string | undefined },
    ) => Effect.Effect<void>;
  }
>()("t3/factory/starter/factoryStarterRun/FactoryStarterPort") {}

const json = <A>() => Schema.Unknown as unknown as Schema.Codec<A, A>;
const CHECK_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const DURATION = /^[1-9]\d{0,3} (second|minute|hour)s?$/;
/** At most this many checks are offered, of the 20 a setup holds. */
const MAX_CHECKS = 8;
const FILE_TEXT_LIMIT = 6000;
const BRIEF_TEXT_LIMIT = 60_000;

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max)}\n[... cut at ${max} characters]`;

/** The drafting agent's brief: the files read, the draft so far, and what a check may be. */
export function starterBrief(prepared: StarterPrepared): string {
  let budget = BRIEF_TEXT_LIMIT;
  const files: Array<string> = [];
  for (const [file, text] of prepared.texts) {
    const shown = clip(text, Math.min(FILE_TEXT_LIMIT, budget));
    if (budget <= 0) {
      files.push(`### ${file}\n\n(not shown: the brief is full)`);
      continue;
    }
    budget -= shown.length;
    files.push(`### ${file}\n\n\`\`\`\n${shown}\n\`\`\``);
  }
  return [
    "## Your job",
    "",
    "Draft the checks a software factory runs on every task of this repository: the commands that prove a change still builds and passes its tests. Read only; change no file.",
    "",
    "- Take every command from what the project itself says: its CI workflows first, then its build and test files, its Makefile, its README and agent guides. Never invent a command the project does not name, and never one that deploys, publishes, pushes, signs in or needs a secret.",
    "- One check per CI job is a good shape: its install, build, lint and test steps joined with `&&`, so they run in one place. Leave out steps that only exist for CI itself (caching, uploading results, setting up a language).",
    '- `name`: lowercase letters, digits and dashes, starting with a letter. `source`: where it came from, in words people read, such as `From the CI workflow "CI", job "test"` or `From the README\'s Testing section`. `tool`: the program it needs (go, cargo, dotnet, mvn, gradle, python3, ruby, composer, node, make) or null. `image`: an official Docker image that has that program at the version the project asks for, or null.',
    `- This instance has: ${prepared.tools.length === 0 ? "no language toolchains" : prepared.tools.join(", ")}. ${prepared.docker ? "A check runs with the instance's own tool, and in your image through Docker when the tool is missing or that run fails, so name the image." : "It has no Docker, so a check whose tool it lacks cannot run."}`,
    "- Every check is tried once on the base branch after you answer; only the ones that pass are offered. Return no checks when the project names none.",
    "- `context`: which of these root files every agent should read first: " +
      (prepared.guides.length === 0 ? "(none here)" : prepared.guides.join(", ")) +
      ". `summary`: one sentence on what the project is and how it is checked.",
    "",
    "## The draft from the project's files",
    "",
    prepared.drafted.length === 0
      ? "(nothing found)"
      : prepared.drafted
          .map(
            (check) =>
              `- ${check.name}: \`${check.run}\` (${check.source}; tool ${check.tool ?? "none"}, image ${check.image ?? "none"})`,
          )
          .join("\n"),
    "",
    `## The repository at ${prepared.base}`,
    "",
    `Names at the root: ${prepared.rootNames.join(", ")}`,
    "",
    ...files,
  ].join("\n");
}

/** The agent's checks, kept only where they fit the setup's format. */
export const candidatesOf = (draft: StarterDraft): ReadonlyArray<StarterCandidate> => {
  const names = new Set<string>();
  const kept = draft.checks.flatMap((check) => {
    const run = check.run.trim();
    if (!CHECK_NAME.test(check.name) || names.has(check.name)) return [];
    // The Docker form adds about 150 characters; a setup's command holds 2000.
    if (run.length === 0 || run.length > 1500) return [];
    names.add(check.name);
    return [
      {
        name: check.name,
        run,
        timeout:
          check.timeout !== undefined && DURATION.test(check.timeout)
            ? check.timeout
            : "30 minutes",
        source:
          check.source.replace(/\s+/g, " ").trim().slice(0, 300) ||
          "Drafted from the project's files",
        tool: check.tool,
        image: check.image !== null && isFactoryDockerImage(check.image) ? check.image : null,
      },
    ];
  });
  return kept.slice(0, MAX_CHECKS);
};

/**
 * What the drafting agent may use: reading the repository, nothing that runs or writes. ToolSearch
 * loads deferred tools, its result tool among them; it reads nothing itself.
 */
const DRAFTER_TOOLS = ["Read", "Glob", "Grep", "ToolSearch"] as const;

const DRAFTER_INSTRUCTIONS =
  "You draft the checks of a software factory's starter setup from a repository's own files. You only read; you never change a file, run a build or ask anyone a question.";

/** The starter run: prepare, draft, ask on an instance that is not sealed, try, write. */
export const factoryStarter = (port: FactoryStarterPort["Service"]) =>
  workflow(
    FACTORY_STARTER_WORKFLOW,
    {
      version: 1,
      payload: StarterPayload,
      onEnd: (payload, end) => port.finish(payload, end),
    },
    (payload, run) =>
      Effect.gen(function* () {
        // A step that fails ends the draft for the owner to start again, never a paused run.
        const end = (reason: string) =>
          step(
            "failed",
            { returns: Schema.Void },
            port.awaiting(payload, run.id, { failed: reason }),
          );
        const prepared = yield* step.try(
          "prepare",
          { returns: json<StarterPrepared>() },
          port.prepare(payload, run.id),
        );
        if (prepared.outcome === "failed") return yield* end(prepared.reason);
        const facts = prepared.value;
        let candidates = facts.drafted;
        let context: ReadonlyArray<string> = facts.guides.filter(
          (file) => file === "AGENTS.md" || file === "CLAUDE.md",
        );
        if (facts.model !== null) {
          const drafted = yield* agent.try("draft", {
            brief: starterBrief(facts),
            returns: StarterDraft,
            project: payload.projectId,
            title: "Factory: drafting the starter setup",
            model: facts.model,
            runtimeMode: "auto",
            interactionMode: "plan",
            agentProfile: {
              instructions: DRAFTER_INSTRUCTIONS,
              // It only reads: no tool that runs a command or changes a file, on any instance.
              tools: [...DRAFTER_TOOLS],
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
            timeout: "15 minutes",
          });
          // An agent that could not answer leaves the draft from the files standing.
          if (drafted.outcome === "done") {
            const fromAgent = candidatesOf(drafted.value);
            if (!facts.keepDraft && (fromAgent.length > 0 || facts.drafted.length === 0))
              candidates = fromAgent;
            const named = drafted.value.context.filter((file) => facts.guides.includes(file));
            if (named.length > 0) context = named;
          }
        }
        const tools = new Set(facts.tools);
        // A command past what a setup's check holds is left out rather than failing the setup.
        // A command past what a setup's check holds is left out rather than failing the setup; a
        // second try in Docker that would be too long is dropped, the check kept.
        const tooLong = candidates.filter(
          (check) =>
            (runnableOn(check, { tools, docker: facts.docker })?.run ?? check.run).length >
            MAX_CHECK_RUN,
        );
        const leftOut = tooLong.map((check) => ({
          name: check.name,
          source: check.source,
          why: `Its command is longer than the ${MAX_CHECK_RUN} characters a check holds.`,
          tooLong: true,
        }));
        candidates = candidates.filter((check) => !tooLong.includes(check));
        const runs: ReadonlyArray<StarterCommandText> = candidates.flatMap((check) => {
          const runnable = runnableOn(check, { tools, docker: facts.docker });
          if (runnable === null) return [];
          return [
            {
              name: check.name,
              run: runnable.run,
              ...(runnable.fallback === null || runnable.fallback.length > MAX_CHECK_RUN
                ? {}
                : { fallback: runnable.fallback }),
              source: check.source,
            },
          ];
        });
        // On an instance that is not sealed, nothing runs before the owner approves its text.
        let approved = facts.sealed || runs.length === 0;
        if (!approved) {
          yield* step(
            "awaiting",
            { returns: Schema.Void },
            port.awaiting(payload, run.id, { commands: runs }),
          );
          const answer = yield* ask(STARTER_QUESTION, {
            title: `Try these ${runs.length} check commands on ${facts.base}?`,
            kind: "commands",
            choices: ["approve", "skip"],
            data: {
              commands: runs.map((text) => ({
                name: text.name,
                run: text.run,
                ...(text.fallback === undefined ? {} : { fallback: text.fallback }),
                source: text.source,
              })),
            },
          });
          approved = Option.isSome(answer) && answer.value.choice === "approve";
          yield* step(
            "resumed",
            { returns: Schema.Void },
            port.awaiting(payload, run.id, "resumed"),
          );
        }
        const offer = (
          checks: ReadonlyArray<StarterCandidate>,
          runOf: (check: StarterCandidate, index: number) => string,
        ) =>
          checks.map((check, index) => ({
            name: check.name,
            run: runOf(check, index),
            timeout: check.timeout,
            source: check.source,
            ...(check.required === false ? { required: false as const } : {}),
            ...(check.env === undefined ? {} : { env: check.env }),
          }));
        let checks: StarterChecks;
        if (!approved) {
          checks = {
            offered: offer(
              candidates.filter((check) => runs.some((text) => text.name === check.name)),
              (check) => runs.find((text) => text.name === check.name)!.run,
            ),
            failed: leftOut,
            base: facts.base,
            tried: false,
          };
        } else {
          // One draft builds and tests at a time, beside the tasks; waiting for an answer holds none.
          const tried = yield* within(
            "factory-starter-try",
            { limit: 1 },
            step.try(
              "try",
              { returns: json<ReadonlyArray<StarterTried>>() },
              port.tryChecks(payload, run.id, facts, candidates, runs),
            ),
          );
          if (tried.outcome === "failed") return yield* end(tried.reason);
          const resultOf = (check: StarterCandidate) =>
            tried.value.find((entry) => entry.name === check.name);
          const passed = candidates.filter((check) => resultOf(check)?.passed === true);
          checks = {
            offered: offer(passed, (check) => resultOf(check)!.run),
            failed: [
              ...leftOut,
              ...candidates.flatMap((check) => {
                const result = resultOf(check);
                return result === undefined || result.passed
                  ? []
                  : [
                      {
                        name: check.name,
                        source: check.source,
                        why: result.why,
                        ran: result.ran,
                      },
                    ];
              }),
            ],
            base: facts.base,
            tried: true,
          };
        }
        const written = yield* step.try(
          "write",
          { returns: Schema.Void },
          port.write(payload, run.id, { checks, context }),
        );
        if (written.outcome === "failed") return yield* end(written.reason);
      }),
  );
