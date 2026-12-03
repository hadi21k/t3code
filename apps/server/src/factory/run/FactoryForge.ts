import { type ProjectId, pullRequestConversationThreads } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as PullRequests from "../../pullRequest/PullRequestService.ts";
import { ProcessRunner } from "../../processRunner.ts";
import {
  FactoryStepError,
  type PullRequestLook,
  type PullRequestOpened,
  type ReviewComment,
} from "./FactoryStepPort.ts";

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
 * request here and reads its state and comments; it never merges and never comments (D22, D26).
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
  }
>()("t3/factory/run/FactoryForge") {}

const failed = (operation: string) => (cause: unknown) =>
  new FactoryStepError({
    operation,
    detail: cause instanceof Error ? cause.message : String(cause),
  });

const PULL_URL = /^https?:\/\/([^/]+)\/(.+)\/(?:pull|merge_requests|pull-requests)\/(\d+)/;

/** T3's own source control: `commit_push_pr` on the worktree, then the PR service to read it. */
export const layer = Layer.effect(
  FactoryForge,
  Effect.gen(function* () {
    const git = yield* GitWorkflow.GitWorkflowService;
    const manager = yield* GitManager.GitManager;
    const pullRequests = yield* PullRequests.PullRequestService;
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
          comments: [...conversation, ...threads].filter(
            (comment) => !known.has(comment.id) && comment.body.trim().length > 0,
          ),
        };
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
  readonly body: string;
  state: "open" | "merged" | "closed";
  readonly commits: Array<string>;
  readonly comments: Array<ReviewComment>;
  /** The forge's own times, as a script sets them; `createdAt` is set when it opens. */
  createdAt?: string;
  mergedAt?: string | null;
  closedAt?: string | null;
  /** Actions anyone asked of it; the factory must never ask to merge or comment. */
  readonly actions: Array<string>;
}

interface FakeState {
  next: number;
  readonly pullRequests: Array<FakePullRequest>;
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
export const layerFake = (file: string | null) =>
  Layer.effect(
    FactoryForge,
    Effect.gen(function* () {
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
          yield* save({ next: number + 1, pullRequests: [...state.pullRequests, created] });
          return { number, url: created.url, commit: commit.commit, pushed: true };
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
          const reviewTimes = found.comments
            .flatMap((comment) => (comment.createdAt === undefined ? [] : [comment.createdAt]))
            .toSorted();
          return {
            state: found.state,
            comments: found.comments.filter((comment) => !known.has(comment.id)),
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
    }),
  );
