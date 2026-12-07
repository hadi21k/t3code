import {
  type ProjectId,
  type PullRequestMergeMethod,
  pullRequestConversationThreads,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as PullRequests from "../../pullRequest/PullRequestService.ts";
import { ProcessRunner } from "../../processRunner.ts";
import {
  type CiStanding,
  FactoryStepError,
  type MergeOutcome,
  type PullRequestLook,
  type PullRequestOpened,
  type PullRequestStanding,
  type RevertReason,
  type ReviewComment,
} from "./FactoryStepPort.ts";
import { isCiDefinition, revertBodyOf } from "./mergePolicy.ts";

export interface OpenInput {
  readonly projectId: ProjectId;
  readonly actionId: string;
  readonly round: number;
  readonly worktree: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
  readonly existing: PullRequestOpened | null;
}

/**
 * Where a run's pull request lives. The factory commits, pushes and opens or updates its pull
 * request here and reads its state and comments. It never comments (D26). It merges only as the
 * engine's own step under the project's merge level (D48), never through an agent's tool.
 */
export class FactoryForge extends Context.Service<
  FactoryForge,
  {
    readonly open: (input: OpenInput) => Effect.Effect<PullRequestOpened, FactoryStepError>;
    readonly look: (
      projectId: ProjectId,
      pullRequest: PullRequestOpened,
      seen: ReadonlyArray<string>,
    ) => Effect.Effect<PullRequestLook, FactoryStepError>;
    /**
     * Writes the body again with its images uploaded, each embedded as `./<name>` (D41). Only
     * GitHub takes uploads; another forge keeps the body it was opened with.
     */
    readonly describe: (
      projectId: ProjectId,
      pullRequest: PullRequestOpened,
      body: string,
      images: ReadonlyArray<{ readonly path: string; readonly name: string }>,
    ) => Effect.Effect<void, FactoryStepError>;
    /** Its head, CI on that head, and whether the repository's own rules let it merge (D48). */
    readonly standing: (
      projectId: ProjectId,
      pullRequest: PullRequestOpened,
    ) => Effect.Effect<PullRequestStanding, FactoryStepError>;
    /**
     * Merges by `method` when the repository allows it, else its first allowed method, refused
     * unless the head is still `commit`. A refusal is an outcome, not a failure.
     */
    readonly merge: (
      projectId: ProjectId,
      pullRequest: PullRequestOpened,
      commit: string | null,
      method: PullRequestMergeMethod | null,
    ) => Effect.Effect<MergeOutcome, FactoryStepError>;
    /** CI on any commit of the pull request's repository. */
    readonly ci: (
      projectId: ProjectId,
      pullRequest: PullRequestOpened,
      commit: string,
    ) => Effect.Effect<CiStanding, FactoryStepError>;
    /** Opens the pull request that reverts a merged one. */
    readonly revert: (
      projectId: ProjectId,
      pullRequest: PullRequestOpened,
      why: RevertReason,
    ) => Effect.Effect<PullRequestOpened, FactoryStepError>;
  }
>()("t3/factory/run/FactoryForge") {}

/** GitHub's conclusions and states that fail a check, and those not finished yet. */
const FAILED_CI = new Set([
  "FAILURE",
  "ERROR",
  "CANCELLED",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
]);
const RUNNING_CI = new Set([
  "PENDING",
  "EXPECTED",
  "QUEUED",
  "IN_PROGRESS",
  "WAITING",
  "REQUESTED",
]);

/** One CI result as GitHub reports it: a check run's status and conclusion, or a status's state. */
interface CiEntry {
  readonly name: string;
  readonly status: string | null;
  readonly conclusion: string | null;
}

/** All of a commit's CI in one state: failed wins, then running; nothing reported is `none`. */
export const ciStandingOf = (entries: ReadonlyArray<CiEntry>): CiStanding => {
  const upper = (value: string | null) => (value ?? "").toUpperCase();
  const failed = entries.filter((entry) => FAILED_CI.has(upper(entry.conclusion)));
  if (failed.length > 0) return { state: "failed", names: failed.map((entry) => entry.name) };
  const running = entries.filter(
    (entry) =>
      RUNNING_CI.has(upper(entry.conclusion)) ||
      (entry.status !== null && upper(entry.status) !== "COMPLETED" && entry.conclusion === null),
  );
  if (running.length > 0) return { state: "running", names: running.map((entry) => entry.name) };
  return { state: entries.length === 0 ? "none" : "passed", names: [] };
};

/** GitHub's `mergeStateStatus` and draft flag, as whether the repository lets it merge now. */
export const protectionOf = (
  mergeStateStatus: string | null,
  mergeable: string | null,
  draft: boolean,
): PullRequestStanding["protection"] => {
  if (draft) return "draft";
  if (mergeable === "CONFLICTING") return "conflict";
  switch (mergeStateStatus) {
    case "CLEAN":
    case "HAS_HOOKS":
    // Mergeable with checks not passing; the CI condition judges those.
    case "UNSTABLE":
      return "allowed";
    case "BLOCKED":
      return "blocked";
    case "BEHIND":
      return "behind";
    case "DIRTY":
      return "conflict";
    case "DRAFT":
      return "draft";
    default:
      return "unknown";
  }
};

const isGitHub = (pullRequest: PullRequestOpened) => pullRequest.url.includes("/pull/");

/** Reads of GitHub's merge state before an UNKNOWN stands, a few seconds apart. */
const PROTECTION_READS = 6;

const failed = (operation: string) => (cause: unknown) =>
  new FactoryStepError({
    operation,
    detail: cause instanceof Error ? cause.message : String(cause),
  });

const PULL_URL = /^https?:\/\/([^/]+)\/(.+)\/(?:pull|merge_requests|pull-requests)\/(\d+)/;

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** GitHub's repository permissions that include write access (`collaborators/{user}/permission`). */
const WRITE_PERMISSIONS = new Set(["admin", "maintain", "write"]);

/**
 * Splits new comments into those from people with write access, which become agent work, and the
 * rest, which are only shown on the task (D49). A comment with no known author has no access; one
 * whose author's access could not be read is left out of both and asked about at the next look.
 */
const splitByWriteAccess = Effect.fn("FactoryForge.splitByWriteAccess")(function* (
  comments: ReadonlyArray<ReviewComment>,
  canWrite: (login: string) => Effect.Effect<boolean | null>,
) {
  const answers = new Map<string, boolean | null>();
  const writers: Array<ReviewComment> = [];
  const outside: Array<ReviewComment> = [];
  for (const comment of comments) {
    const login = comment.author;
    let writes: boolean | null = false;
    if (login !== null) {
      writes = answers.has(login) ? (answers.get(login) ?? null) : yield* canWrite(login);
      answers.set(login, writes);
    }
    if (writes === true) writers.push(comment);
    else if (writes === false) outside.push(comment);
  }
  return { comments: writers, outside };
});

/**
 * GitHub's own answer for a commenter, or null when it could not be read. A pull request that is
 * not GitHub's (its address has no `/pull/`) has no answer to ask for: the comment is shown and not
 * acted on. GitHub on another host is asked there.
 */
const gitHubWriteAccess =
  (runner: ProcessRunner["Service"]) =>
  (host: string | undefined, repository: string, gitHub: boolean) =>
  (login: string) =>
    !gitHub
      ? Effect.succeed<boolean | null>(false)
      : runner
          .run({
            command: "gh",
            args: [
              "api",
              ...(host === undefined || host === "github.com" ? [] : ["--hostname", host]),
              `repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`,
              "--jq",
              ".permission",
            ],
            timeout: "20 seconds",
          })
          .pipe(
            Effect.map((output) => {
              if (Number(output.code ?? 1) !== 0) {
                // GitHub answers 404 for a login it does not know: no access, not a failed read.
                return /HTTP 404/.test(output.stderr) ? false : null;
              }
              return WRITE_PERMISSIONS.has(output.stdout.trim());
            }),
            Effect.orElseSucceed(() => null),
          );

/** T3's own source control: `commit_push_pr` on the worktree, then the PR service to read it. */
export const layer = Layer.effect(
  FactoryForge,
  Effect.gen(function* () {
    const git = yield* GitWorkflow.GitWorkflowService;
    const manager = yield* GitManager.GitManager;
    const pullRequests = yield* PullRequests.PullRequestService;
    const runner = yield* ProcessRunner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const canWrite = gitHubWriteAccess(runner);
    /** `gh` with JSON out; a non-zero exit fails `operation` with what gh said. */
    const ghJson = (operation: string, args: ReadonlyArray<string>) =>
      runner.run({ command: "gh", args, timeout: "1 minute" }).pipe(
        Effect.mapError(failed(operation)),
        Effect.flatMap((out) =>
          Number(out.code ?? 1) === 0
            ? decodeJson(out.stdout).pipe(Effect.mapError(failed(operation)))
            : Effect.fail(
                new FactoryStepError({
                  operation,
                  detail: out.stderr.trim() || `gh exited ${String(out.code)}`,
                }),
              ),
        ),
      );
    const hostArgs = (host: string | undefined) =>
      host === undefined || host === "github.com" ? [] : ["--hostname", host];
    /** Every page of a `gh api` list, one item per output line as its `--jq` writes it. */
    const ghLines = (operation: string, args: ReadonlyArray<string>) =>
      runner.run({ command: "gh", args, timeout: "2 minutes" }).pipe(
        Effect.mapError(failed(operation)),
        Effect.flatMap((out) =>
          Number(out.code ?? 1) === 0
            ? Effect.succeed(out.stdout.split("\n").filter((line) => line.trim().length > 0))
            : Effect.fail(
                new FactoryStepError({
                  operation,
                  detail: out.stderr.trim() || `gh exited ${String(out.code)}`,
                }),
              ),
        ),
      );
    /**
     * All of a commit's check runs and statuses, every page: a failing run past the first page
     * must still fail it.
     */
    const ciOf = Effect.fn("FactoryForge.ciOf")(function* (
      ref: { readonly host?: string; readonly repository: string },
      commit: string,
    ) {
      const operation = "read the CI of a commit";
      const runs = yield* ghLines(operation, [
        "api",
        ...hostArgs(ref.host),
        "--paginate",
        `repos/${ref.repository}/commits/${commit}/check-runs?per_page=100`,
        "--jq",
        ".check_runs[] | {name, status, conclusion}",
      ]);
      const statuses = yield* ghLines(operation, [
        "api",
        ...hostArgs(ref.host),
        "--paginate",
        `repos/${ref.repository}/commits/${commit}/status?per_page=100`,
        "--jq",
        ".statuses[] | {name: .context, status: null, conclusion: .state}",
      ]);
      return ciStandingOf(yield* ciEntriesOf(operation, [...runs, ...statuses]));
    });
    /** Each line a JSON object: a CI entry as the `--jq` filter shaped it. */
    const ciEntriesOf = (operation: string, lines: ReadonlyArray<string>) =>
      Effect.forEach(lines, (line) =>
        decodeJson(line).pipe(
          Effect.mapError(failed(operation)),
          Effect.map((value): CiEntry => {
            const entry = record(value);
            return {
              name: text(entry.name),
              status: text(entry.status) || null,
              conclusion: text(entry.conclusion) || null,
            };
          }),
        ),
      );
    /**
     * GitHub's merge state of the pull request, read again; it says UNKNOWN while it works out a
     * new pull request's mergeability, so that is asked a few times before it stands.
     */
    const freshProtection = Effect.fn("FactoryForge.freshProtection")(function* (
      pullRequest: PullRequestOpened,
    ) {
      if (!isGitHub(pullRequest)) return "unknown" as const;
      let protection: PullRequestStanding["protection"] = "unknown";
      for (let attempt = 0; attempt < PROTECTION_READS && protection === "unknown"; attempt++) {
        if (attempt > 0) yield* Effect.sleep("3 seconds");
        const data = record(
          yield* ghJson("read the pull request", [
            "pr",
            "view",
            pullRequest.url,
            "--json",
            "isDraft,mergeable,mergeStateStatus",
          ]),
        );
        protection = protectionOf(
          text(data.mergeStateStatus) || null,
          text(data.mergeable) || null,
          data.isDraft === true,
        );
      }
      return protection;
    });
    const refOf = (projectId: ProjectId, pullRequest: PullRequestOpened) => {
      const match = PULL_URL.exec(pullRequest.url);
      return {
        projectId,
        ...(match?.[1] === undefined ? {} : { host: match[1] }),
        repository: match?.[2] ?? "",
        number: pullRequest.number,
        allowStale: false,
      };
    };
    return FactoryForge.of({
      open: Effect.fn("FactoryForge.open")(function* (input) {
        const result = yield* git
          .runStackedAction({
            actionId: input.actionId,
            cwd: input.worktree,
            action: "commit_push",
            commitMessage: input.title,
            projectId: input.projectId,
          })
          .pipe(Effect.mapError(failed("push the branch")));
        if (input.existing !== null) {
          return {
            ...input.existing,
            commit: result.commit.commitSha ?? null,
            pushed: result.push.status !== "skipped_up_to_date",
          };
        }
        // Against the task's base and as the stage asks, never the repository's default.
        const pr = yield* manager
          .createPullRequest({
            cwd: input.worktree,
            projectId: input.projectId,
            title: input.title,
            body: input.body,
            baseBranch: input.baseBranch,
            draft: input.draft,
          })
          .pipe(Effect.mapError(failed("open the pull request")));
        if (pr.url === undefined || pr.number === undefined) {
          return yield* new FactoryStepError({
            operation: "open the pull request",
            detail: `the forge opened none (${pr.status})`,
          });
        }
        return {
          number: pr.number,
          url: pr.url,
          commit: result.commit.commitSha ?? null,
          pushed: true,
        };
      }),
      describe: Effect.fn("FactoryForge.describe")(
        function* (_projectId, pullRequest, body, images) {
          const match = PULL_URL.exec(pullRequest.url);
          if (match === null || !pullRequest.url.includes("/pull/")) return;
          // gh rewrites `./<name>` in a body file to the upload of the attached file of that name,
          // read relative to the body file's folder, so the images sit beside it.
          const folder = yield* fileSystem
            .makeTempDirectory({ prefix: "t3-factory-pr-" })
            .pipe(Effect.mapError(failed("write the pull request's body")));
          const edit = Effect.gen(function* () {
            for (const image of images) {
              yield* fileSystem
                .copyFile(image.path, path.join(folder, image.name))
                .pipe(Effect.mapError(failed("attach an image")));
            }
            const bodyFile = path.join(folder, "body.md");
            yield* fileSystem
              .writeFileString(bodyFile, body)
              .pipe(Effect.mapError(failed("write the pull request's body")));
            const out = yield* runner
              .run({
                command: "gh",
                args: [
                  "pr",
                  "edit",
                  pullRequest.url,
                  "--body-file",
                  bodyFile,
                  ...images.flatMap((image) => ["--attach", `./${image.name}`]),
                ],
                cwd: folder,
                timeout: "2 minutes",
              })
              .pipe(Effect.mapError(failed("update the pull request")));
            if (Number(out.code ?? 1) !== 0) {
              return yield* new FactoryStepError({
                operation: "update the pull request",
                detail: out.stderr.trim() || `gh exited ${String(out.code)}`,
              });
            }
          });
          yield* edit.pipe(
            Effect.ensuring(fileSystem.remove(folder, { recursive: true }).pipe(Effect.ignore)),
          );
        },
      ),
      look: Effect.fn("FactoryForge.look")(function* (projectId, pullRequest, seen) {
        const ref = refOf(projectId, pullRequest);
        const detail = yield* pullRequests
          .detail(ref)
          .pipe(Effect.mapError(failed("read the pull request")));
        const activity = yield* pullRequests
          .activity(ref)
          .pipe(Effect.mapError(failed("read the pull request's comments")));
        const known = new Set(seen);
        const conversation: ReadonlyArray<ReviewComment> = activity.comments.map((comment) => ({
          id: comment.id,
          author: comment.author?.login ?? null,
          body: comment.body,
          path: comment.path,
          line: null,
          url: comment.url,
          createdAt: comment.createdAt,
        }));
        const threads: ReadonlyArray<ReviewComment> = pullRequestConversationThreads(activity)
          .filter((thread) => !thread.isResolved)
          .flatMap((thread) =>
            thread.comments.map((comment) => ({
              id: comment.id,
              author: comment.author?.login ?? null,
              body: comment.body,
              path: thread.path,
              line: thread.line,
              url: comment.url,
              createdAt: comment.createdAt,
            })),
          );
        const fresh = [...conversation, ...threads].filter(
          (comment) => !known.has(comment.id) && comment.body.trim().length > 0,
        );
        // The first review, resolved threads included: resolving one does not undo the wait.
        const reviewTimes = [
          ...activity.comments
            .filter((comment) => comment.kind !== "issue-comment")
            .map((comment) => comment.createdAt),
          ...pullRequestConversationThreads(activity).flatMap((thread) =>
            thread.comments.map((comment) => comment.createdAt),
          ),
        ].toSorted();
        return {
          state: detail.state,
          times: {
            createdAt: detail.createdAt,
            firstReviewAt: reviewTimes[0] ?? null,
            mergedAt: detail.mergedAt,
            closedAt: detail.closedAt,
          },
          ...(yield* splitByWriteAccess(
            fresh,
            canWrite(ref.host, ref.repository, pullRequest.url.includes("/pull/")),
          )),
        };
      }),
      standing: Effect.fn("FactoryForge.standing")(function* (projectId, pullRequest) {
        const at = DateTime.formatIso(yield* DateTime.now);
        if (!isGitHub(pullRequest)) {
          // Another forge: T3's own read of the pull request, and no answer on its branch rules.
          const detail = yield* pullRequests
            .detail(refOf(projectId, pullRequest))
            .pipe(Effect.mapError(failed("read the pull request")));
          return {
            state: detail.state,
            head: detail.headSha ?? null,
            ci: ciStandingOf(
              detail.checks
                .filter((check) => check.placeholder !== true)
                .map((check) => ({
                  name: check.name,
                  status: check.status === "pending" ? "IN_PROGRESS" : "COMPLETED",
                  conclusion: check.status === "pending" ? null : check.status.replace("-", "_"),
                })),
            ),
            protection: "unknown" as const,
            mergeCommit: detail.mergeCommitSha ?? null,
            at,
          };
        }
        const data = record(
          yield* ghJson("read the pull request", [
            "pr",
            "view",
            pullRequest.url,
            "--json",
            "state,headRefOid,isDraft,mergeable,mergeStateStatus,mergeCommit,changedFiles",
          ]),
        );
        const ref = refOf(projectId, pullRequest);
        const head = text(data.headRefOid) || null;
        const state = text(data.state).toLowerCase();
        const open = state !== "merged" && state !== "closed";
        // Every changed file, past the first page, so no CI change hides among many; a rename
        // counts by the path it left too. Only an open pull request is judged on them.
        const listed = open
          ? yield* ghLines("read the pull request's files", [
              "api",
              ...hostArgs(ref.host),
              "--paginate",
              `repos/${ref.repository}/pulls/${pullRequest.number}/files?per_page=100`,
              "--jq",
              '.[] | [.filename, (.previous_filename // "")] | @tsv',
            ])
          : [];
        const files = listed.flatMap((line) => line.split("\t").filter((name) => name.length > 0));
        // GitHub lists a few thousand files at most: past that, a CI change could hide unlisted.
        const unlisted =
          open && typeof data.changedFiles === "number" && listed.length < data.changedFiles
            ? ["(more files than GitHub lists)"]
            : [];
        return {
          state: open ? "open" : state === "merged" ? "merged" : "closed",
          head,
          ci: head === null || !open ? { state: "none", names: [] } : yield* ciOf(ref, head),
          protection: protectionOf(
            text(data.mergeStateStatus) || null,
            text(data.mergeable) || null,
            data.isDraft === true,
          ),
          mergeCommit: text(record(data.mergeCommit).oid) || null,
          ciFiles: [...files.filter(isCiDefinition), ...unlisted],
          at,
        };
      }),
      merge: Effect.fn("FactoryForge.merge")(function* (projectId, pullRequest, commit, method) {
        const ref = refOf(projectId, pullRequest);
        // Nothing is asked of the forge before the merge itself: a read failing here is a refusal.
        const read = yield* pullRequests.detail(ref).pipe(Effect.option);
        if (Option.isNone(read)) {
          return { merged: false, detail: "the pull request could not be read" } as const;
        }
        const detail = read.value;
        if (detail.state === "merged") {
          // A step run again after its reply was lost finds its own merge done, on the head it
          // asked for; a merge of another head is someone else's.
          return commit === null || detail.headSha === commit
            ? ({ merged: true, commit: detail.mergeCommitSha ?? null } as const)
            : ({ merged: false, detail: "someone else merged it" } as const);
        }
        // The rules as GitHub reports them now, not as a report read them: an owner with admin
        // rights would otherwise merge past a blocked branch without anyone seeing it.
        const protection = yield* freshProtection(pullRequest).pipe(
          Effect.orElseSucceed(() => "unknown" as const),
        );
        if (protection !== "allowed") {
          return {
            merged: false,
            detail: `the repository's branch rules do not allow the merge now (${protection})`,
          } as const;
        }
        const allowed = detail.capabilities.mergeMethods.filter(
          (candidate) => detail.mergeCapabilities[candidate] === true,
        );
        const chosen = method !== null && allowed.includes(method) ? method : allowed[0];
        if (chosen === undefined) {
          return { merged: false, detail: "the repository allows no merge method" } as const;
        }
        // T3's own merge, as its pull request page runs it: the host and the viewer's rights are
        // checked there, and the head pin refuses a commit nobody checked.
        const refused = yield* pullRequests
          .runAction({
            ...ref,
            action: "merge",
            mergeMethod: chosen,
            ...(commit === null ? {} : { expectedHeadSha: commit }),
          })
          .pipe(
            Effect.as(null),
            Effect.catch((error) => Effect.succeed(error.message)),
          );
        const after = yield* pullRequests.detail(ref).pipe(Effect.option);
        if (refused !== null) {
          // An error may be a lost reply to a merge that happened: the pull request tells.
          if (Option.isSome(after) && after.value.state === "merged") {
            return after.value.headSha === commit || commit === null
              ? ({ merged: true, commit: after.value.mergeCommitSha ?? null } as const)
              : ({ merged: false, detail: "someone else merged it" } as const);
          }
          return Option.isNone(after)
            ? ({ merged: false, detail: refused, queued: true } as const)
            : ({ merged: false, detail: refused } as const);
        }
        if (Option.isNone(after) || after.value.state !== "merged") {
          // Accepted but not seen merged: a merge queue or auto-merge took it, or the read after
          // it failed. Either way the merge was asked for, and the next looks tell.
          return { merged: false, detail: "the forge took the merge", queued: true } as const;
        }
        return { merged: true, commit: after.value.mergeCommitSha ?? null } as const;
      }),
      ci: Effect.fn("FactoryForge.ci")(function* (projectId, pullRequest, commit) {
        if (!isGitHub(pullRequest)) return { state: "none", names: [] } as const;
        return yield* ciOf(refOf(projectId, pullRequest), commit);
      }),
      revert: Effect.fn("FactoryForge.revert")(function* (_projectId, pullRequest, why) {
        if (!isGitHub(pullRequest)) {
          return yield* new FactoryStepError({
            operation: "open the revert",
            detail: "only GitHub pull requests are reverted by the factory",
          });
        }
        const host = PULL_URL.exec(pullRequest.url)?.[1];
        const merged = record(
          yield* ghJson("read the pull request", [
            "pr",
            "view",
            pullRequest.url,
            "--json",
            "id,title",
          ]),
        );
        const opened = record(
          yield* ghJson("open the revert", [
            "api",
            "graphql",
            ...hostArgs(host),
            "-f",
            "query=mutation($id: ID!, $title: String!, $body: String!) { revertPullRequest(input: { pullRequestId: $id, title: $title, body: $body }) { revertPullRequest { number url } } }",
            "-f",
            `id=${text(merged.id)}`,
            "-f",
            `title=Revert "${text(merged.title)}"`,
            "-f",
            `body=${revertBodyOf(pullRequest.number, why)}`,
            "--jq",
            ".data.revertPullRequest.revertPullRequest",
          ]),
        );
        if (typeof opened.number !== "number" || text(opened.url).length === 0) {
          return yield* new FactoryStepError({
            operation: "open the revert",
            detail: "GitHub opened no revert pull request",
          });
        }
        return { number: opened.number, url: text(opened.url), commit: null, pushed: true };
      }),
    });
  }),
);

/** A pull request the fake forge keeps: what a test or a local walk reads and changes. */
export interface FakePullRequest {
  readonly number: number;
  readonly url: string;
  readonly projectId: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly title: string;
  body: string;
  /** The images uploaded with the body, by the name it embeds them under. */
  images?: Array<string>;
  state: "open" | "merged" | "closed";
  readonly commits: Array<string>;
  readonly comments: Array<ReviewComment>;
  /** The forge's own times, as a script sets them; `createdAt` is set when it opens. */
  createdAt?: string;
  mergedAt?: string | null;
  closedAt?: string | null;
  /** Actions anyone asked of it: the factory never comments, and merges only as the engine. */
  readonly actions: Array<string>;
  /** CI on its head as a script sets it; no CI when absent. */
  ci?: "passed" | "failed" | "running";
  /** What the repository's rules say of merging it; allowed when absent. */
  protection?: PullRequestStanding["protection"];
  /** The commit its merge made on the base branch. */
  mergeCommit?: string | null;
}

interface FakeState {
  next: number;
  readonly pullRequests: Array<FakePullRequest>;
  /** CI on commits of the base branch, as a script sets it; no CI for a commit not listed. */
  readonly baseCi?: Record<string, "passed" | "failed" | "running">;
  /** Logins without write access to the repository; everyone else has it. */
  readonly readers?: ReadonlyArray<string>;
  /** A GitHub repository (`owner/name`) whose real permissions decide who has write access. */
  readonly repository?: string;
}

const stateText = (state: FakeState) => JSON.stringify(state, null, 2);

const gitCommit = Effect.fn("FactoryForge.fakeCommit")(function* (worktree: string, title: string) {
  const runner = yield* ProcessRunner;
  const git = (args: ReadonlyArray<string>) =>
    runner
      .run({ command: "git", args, cwd: worktree })
      .pipe(Effect.mapError(failed(`run git ${args[0]}`)));
  yield* git(["add", "-A"]);
  const status = yield* git(["status", "--porcelain"]);
  if (status.stdout.trim().length > 0) {
    yield* git([
      "-c",
      "user.name=T3 Factory",
      "-c",
      "user.email=factory@localhost",
      "commit",
      "-q",
      "-m",
      title,
    ]);
  }
  const head = yield* git(["rev-parse", "HEAD"]);
  return { commit: head.stdout.trim(), committed: status.stdout.trim().length > 0 };
});

/**
 * A forge with no host behind it, for tests and local walks: commits in the worktree and keeps
 * pull requests in a file (or in memory with no file), where a script adds comments or merges.
 */
export const makeFake = Effect.fn("FactoryForge.makeFake")(function* (file: string | null) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner;
  const memory = yield* Ref.make<FakeState>({ next: 1, pullRequests: [] });
  const load =
    file === null
      ? Ref.get(memory)
      : fileSystem.readFileString(file).pipe(
          Effect.map((text) => JSON.parse(text) as FakeState),
          Effect.orElseSucceed((): FakeState => ({ next: 1, pullRequests: [] })),
        );
  const save = (state: FakeState) =>
    file === null
      ? Ref.set(memory, state)
      : Effect.gen(function* () {
          yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
          yield* fileSystem.writeFileString(file, stateText(state));
        }).pipe(Effect.orDie);
  return FactoryForge.of({
    open: Effect.fn("FactoryForge.fakeOpen")(function* (input) {
      const commit = yield* gitCommit(input.worktree, input.title).pipe(
        Effect.provideService(ProcessRunner, runner),
      );
      const state = yield* load;
      const existing = state.pullRequests.find(
        (pr) =>
          pr.projectId === input.projectId && pr.branch === input.branch && pr.state === "open",
      );
      if (existing !== undefined) {
        if (commit.committed) existing.commits.push(commit.commit);
        yield* save(state);
        return {
          number: existing.number,
          url: existing.url,
          commit: commit.commit,
          pushed: commit.committed,
        };
      }
      const number = state.next;
      const created: FakePullRequest = {
        number,
        url: `https://forge.invalid/${input.projectId}/pull/${number}`,
        projectId: input.projectId,
        branch: input.branch,
        baseBranch: input.baseBranch,
        title: input.title,
        body: input.body,
        state: "open",
        commits: [commit.commit],
        comments: [],
        createdAt: DateTime.formatIso(yield* DateTime.now),
        actions: [],
      };
      // The file's other fields (who may write, which repository) stay as the test set them.
      yield* save({
        ...state,
        next: number + 1,
        pullRequests: [...state.pullRequests, created],
      });
      return { number, url: created.url, commit: commit.commit, pushed: true };
    }),
    describe: Effect.fn("FactoryForge.fakeDescribe")(
      function* (_projectId, pullRequest, body, images) {
        const state = yield* load;
        const found = state.pullRequests.find((pr) => pr.url === pullRequest.url);
        if (found === undefined) return;
        found.body = body;
        found.images = images.map((image) => image.name);
        yield* save(state);
      },
    ),
    standing: Effect.fn("FactoryForge.fakeStanding")(function* (_projectId, pullRequest) {
      const found = (yield* load).pullRequests.find((pr) => pr.url === pullRequest.url);
      if (found === undefined) {
        return yield* new FactoryStepError({
          operation: "read the pull request",
          detail: `${pullRequest.url} is not known`,
        });
      }
      return {
        state: found.state,
        head: found.commits.at(-1) ?? null,
        ci:
          found.ci === undefined
            ? { state: "none", names: [] }
            : { state: found.ci, names: found.ci === "passed" ? [] : ["ci"] },
        protection: found.protection ?? "allowed",
        mergeCommit: found.mergeCommit ?? null,
        at: DateTime.formatIso(yield* DateTime.now),
      };
    }),
    merge: Effect.fn("FactoryForge.fakeMerge")(function* (_projectId, pullRequest, commit) {
      const state = yield* load;
      const found = state.pullRequests.find((pr) => pr.url === pullRequest.url);
      // As the real forge: a step run again after a lost reply finds its own merge.
      if (
        found?.state === "merged" &&
        (commit === null || found.commits.at(-1) === commit) &&
        found.mergeCommit !== undefined
      ) {
        return { merged: true, commit: found.mergeCommit } as const;
      }
      if (found === undefined || found.state !== "open") {
        return { merged: false, detail: "the pull request is not open" } as const;
      }
      found.actions.push(`merge${commit === null ? "" : `:${commit}`}`);
      if (commit !== null && found.commits.at(-1) !== commit) {
        yield* save(state);
        return { merged: false, detail: "the head is no longer the commit checked" } as const;
      }
      if ((found.protection ?? "allowed") !== "allowed") {
        yield* save(state);
        return {
          merged: false,
          detail: `the repository's branch rules do not allow the merge now (${found.protection})`,
        } as const;
      }
      found.state = "merged";
      found.mergedAt = DateTime.formatIso(yield* DateTime.now);
      found.mergeCommit = `merge-${found.number}`;
      yield* save(state);
      return { merged: true, commit: found.mergeCommit } as const;
    }),
    ci: Effect.fn("FactoryForge.fakeCi")(function* (_projectId, _pullRequest, commit) {
      const ci = (yield* load).baseCi?.[commit];
      return ci === undefined
        ? ({ state: "none", names: [] } as const)
        : { state: ci, names: ci === "passed" ? [] : ["ci"] };
    }),
    revert: Effect.fn("FactoryForge.fakeRevert")(function* (projectId, pullRequest, why) {
      const state = yield* load;
      const found = state.pullRequests.find((pr) => pr.url === pullRequest.url);
      if (found === undefined || found.state !== "merged") {
        return yield* new FactoryStepError({
          operation: "open the revert",
          detail: "only a merged pull request is reverted",
        });
      }
      const number = state.next;
      const commit = `revert-${found.number}`;
      const created: FakePullRequest = {
        number,
        url: `https://forge.invalid/${projectId}/pull/${number}`,
        projectId,
        branch: `revert-${found.number}`,
        baseBranch: found.baseBranch,
        title: `Revert "${found.title}"`,
        body: revertBodyOf(found.number, why),
        state: "open",
        commits: [commit],
        comments: [],
        createdAt: DateTime.formatIso(yield* DateTime.now),
        actions: [],
      };
      yield* save({
        ...state,
        next: number + 1,
        pullRequests: [...state.pullRequests, created],
      });
      return { number, url: created.url, commit, pushed: true };
    }),
    look: Effect.fn("FactoryForge.fakeLook")(function* (_projectId, pullRequest, seen) {
      const state = yield* load;
      const found = state.pullRequests.find((pr) => pr.url === pullRequest.url);
      if (found === undefined) {
        return yield* new FactoryStepError({
          operation: "read the pull request",
          detail: `${pullRequest.url} is not known`,
        });
      }
      const known = new Set(seen);
      const readers = new Set(state.readers ?? []);
      const reviewTimes = found.comments
        .flatMap((comment) => (comment.createdAt === undefined ? [] : [comment.createdAt]))
        .toSorted();
      return {
        state: found.state,
        ...(yield* splitByWriteAccess(
          found.comments.filter((comment) => !known.has(comment.id)),
          state.repository === undefined
            ? (login) => Effect.succeed(!readers.has(login))
            : gitHubWriteAccess(runner)(undefined, state.repository, true),
        )),
        ...(found.createdAt === undefined
          ? {}
          : {
              times: {
                createdAt: found.createdAt,
                firstReviewAt: reviewTimes[0] ?? null,
                mergedAt: found.mergedAt ?? null,
                closedAt: found.closedAt ?? null,
              },
            }),
      };
    }),
  });
});

export const layerFake = (file: string | null) => Layer.effect(FactoryForge, makeFake(file));

/**
 * The forge a run's pull request goes to: a benchmark's run (D44) always gets the local one, so it
 * pushes nothing and opens no pull request anywhere, whatever the instance's forge is.
 */
export const forgeOf = <F>(bench: unknown, forges: { readonly real: F; readonly local: F }): F =>
  bench === undefined ? forges.real : forges.local;
