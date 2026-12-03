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

import { step, workflow } from "../../workflows/workflow.ts";
import type { AgentModel } from "../../workflows/WorkflowAgents.ts";
import { agent, ask } from "../../workflows/workflowAgent.ts";
import type { StarterChecks } from "../factoryStarter.ts";
import { runnableOn } from "./draftChecks.ts";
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

export interface StarterTried {
  readonly name: string;
  readonly passed: boolean;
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
    /**
     * Runs each check once in the checkout, in order; on a sealed instance a check that fails with
     * the instance's own tools is tried again in its image.
     */
    readonly tryChecks: (
      p: StarterPayload,
      runId: string,
      prepared: StarterPrepared,
      checks: ReadonlyArray<StarterCandidate>,
    ) => Effect.Effect<ReadonlyArray<StarterTried>, FactoryStepError>;
    /** Shows the commands waiting for the owner's approval, or that the draft goes on. */
    readonly awaiting: (
      p: StarterPayload,
      commands: ReadonlyArray<{
        readonly name: string;
        readonly run: string;
        readonly source: string;
      }> | null,
    ) => Effect.Effect<void, FactoryStepError>;
    /** Stores the starter setup with the checks that passed. */
    readonly write: (
      p: StarterPayload,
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
const DURATION = /^\d+ (second|minute|hour)s?$/;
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
    `- This instance has: ${prepared.tools.length === 0 ? "no language toolchains" : prepared.tools.join(", ")}. ${prepared.docker ? "A check whose tool it lacks runs in your image through Docker, so name the image." : "It has no Docker, so a check whose tool it lacks cannot run."}`,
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
  return draft.checks.flatMap((check) => {
    const run = check.run.trim();
    if (!CHECK_NAME.test(check.name) || names.has(check.name)) return [];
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
        source: check.source.trim().slice(0, 300) || "Drafted from the project's files",
        tool: check.tool,
        image: check.image !== null && isFactoryDockerImage(check.image) ? check.image : null,
      },
    ];
  });
};

const DRAFTER_INSTRUCTIONS =
  "You draft the checks of a software factory's starter setup from a repository's own files. You only read; you never change a file, run a build or ask anyone a question.";

/** The starter run: prepare, draft, try, write. */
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
        const prepared = yield* step(
          "prepare",
          { returns: json<StarterPrepared>() },
          port.prepare(payload, run.id),
        );
        let candidates = prepared.drafted;
        let context: ReadonlyArray<string> = prepared.guides.filter(
          (file) => file === "AGENTS.md" || file === "CLAUDE.md",
        );
        if (prepared.model !== null) {
          const drafted = yield* agent.try("draft", {
            brief: starterBrief(prepared),
            returns: StarterDraft,
            project: payload.projectId,
            title: "Factory: drafting the starter setup",
            model: prepared.model,
            runtimeMode: "auto",
            interactionMode: "plan",
            agentProfile: {
              instructions: DRAFTER_INSTRUCTIONS,
              // The factory's T3 write tools stay out of its reach, as for every stage.
              deniedTools: [
                ...factoryDeniedToolNames(),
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
            if (!prepared.keepDraft && (fromAgent.length > 0 || prepared.drafted.length === 0))
              candidates = fromAgent;
            const named = drafted.value.context.filter((file) => prepared.guides.includes(file));
            if (named.length > 0) context = named;
          }
        }
        // On an instance that is not sealed, nothing runs before the owner approves its text.
        const runs = candidates.map((check) => ({
          name: check.name,
          run:
            runnableOn(check, { tools: new Set(prepared.tools), docker: prepared.docker })?.run ??
            check.run,
          source: check.source,
        }));
        let approved = prepared.sealed || candidates.length === 0;
        if (!approved) {
          yield* step("awaiting", { returns: Schema.Void }, port.awaiting(payload, runs));
          const answer = yield* ask(STARTER_QUESTION, {
            title: `Try these ${runs.length} check commands once on ${prepared.base}?`,
            kind: "commands",
            choices: ["approve", "skip"],
            data: { commands: runs },
          });
          approved = Option.isSome(answer) && answer.value.choice === "approve";
          yield* step("resumed", { returns: Schema.Void }, port.awaiting(payload, null));
        }
        if (!approved) {
          yield* step(
            "write",
            { returns: Schema.Void },
            port.write(payload, {
              checks: {
                offered: candidates.map((check, index) => ({
                  name: check.name,
                  run: runs[index]!.run,
                  timeout: check.timeout,
                  source: check.source,
                  ...(check.required === false ? { required: false as const } : {}),
                  ...(check.env === undefined ? {} : { env: check.env }),
                })),
                failed: [],
                base: prepared.base,
                tried: false,
              },
              context,
            }),
          );
          return;
        }
        const tried = yield* step(
          "try",
          { returns: json<ReadonlyArray<StarterTried>>() },
          port.tryChecks(payload, run.id, prepared, candidates),
        );
        const offered = candidates.flatMap((check) => {
          const result = tried.find((entry) => entry.name === check.name);
          return result === undefined || !result.passed
            ? []
            : [
                {
                  name: check.name,
                  run: result.run,
                  timeout: check.timeout,
                  source: check.source,
                  ...(check.required === false ? { required: false as const } : {}),
                  ...(check.env === undefined ? {} : { env: check.env }),
                },
              ];
        });
        const failed = candidates.flatMap((check) => {
          const result = tried.find((entry) => entry.name === check.name);
          return result === undefined || result.passed
            ? []
            : [{ name: check.name, source: check.source, why: result.why }];
        });
        yield* step(
          "write",
          { returns: Schema.Void },
          port.write(payload, {
            checks: { offered, failed, base: prepared.base, tried: true },
            context,
          }),
        );
      }),
  );
