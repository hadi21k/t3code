import {
  FactoryRequestError,
  type FactoryTaskChangesResult,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import { ProcessRunner } from "../../processRunner.ts";
import * as PullRequests from "../../pullRequest/PullRequestService.ts";
import { taskGitEnv, taskGitOf } from "../containers/taskGit.ts";
import { FactoryStore } from "../FactoryStore.ts";
import { diffBaseOf, startedOnBlockersKey } from "../objectives/blockers.ts";
import { FactoryRunStore } from "./FactoryRunStore.ts";

/** Past this the patch is cut; the files list stays whole. */
const PATCH_LIMIT = 200_000;
/** New files past this are left out of a worktree's changes. */
const NEW_FILES_LIMIT = 200;
/** Without renames, and NUL-separated so each numstat entry names one path as it is on disk. */
const DIFF = ["-c", "core.quotePath=false", "diff", "--no-renames"];
const NUMSTAT = ["--numstat", "-z"];
const PULL_URL = /^https?:\/\/([^/]+)\/(.+)\/(?:pull|merge_requests|pull-requests)\/(\d+)/;

/** The branch a task's attempt works on, as the run names it. */
export const taskBranch = (key: string, attempt: number) =>
  `factory/${key.toLowerCase()}-a${attempt}`;

/**
 * Where a task's worktree lives; a hash of the project id keeps two folders of the same name
 * apart, as ids share prefixes (`mcp:`) and hold characters some filesystems refuse.
 */
export const worktreePathOf = (
  path: Path.Path,
  worktreesDir: string,
  input: { readonly root: string; readonly projectId: string; readonly branch: string },
) =>
  path.join(
    worktreesDir,
    `${path.basename(input.root)}-${(Hash.string(input.projectId) >>> 0).toString(16).padStart(8, "0")}`,
    input.branch.replaceAll("/", "-"),
  );

export class FactoryChanges extends Context.Service<
  FactoryChanges,
  {
    readonly read: (
      project: { readonly projectId: ProjectId; readonly workspaceRoot: string },
      number: number,
    ) => Effect.Effect<FactoryTaskChangesResult, FactoryRequestError>;
  }
>()("t3/factory/run/FactoryChanges") {}

export const layer = Layer.effect(
  FactoryChanges,
  Effect.gen(function* () {
    const store = yield* FactoryStore;
    const runs = yield* FactoryRunStore;
    const runner = yield* ProcessRunner;
    const pullRequests = yield* PullRequests.PullRequestService;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = (cwd: string, args: ReadonlyArray<string>) => gitOutput(runner, cwd, args);
    // A task can repoint its worktree's `.git` inside its container (D49); git here reads the
    // folders the server made for it.
    const worktreeDiff = (root: string, worktree: string, base: string) =>
      taskGitOf(root, worktree).pipe(
        Effect.orElseSucceed(() => null),
        Effect.flatMap((taskGit) =>
          worktreeDiffOf(
            { runner, fileSystem, path },
            worktree,
            base,
            taskGit === null ? {} : taskGitEnv(taskGit, worktree),
          ),
        ),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    return FactoryChanges.of({
      read: Effect.fn("FactoryChanges.read")(function* (project, number) {
        const task = yield* store.getTaskByNumber(project.projectId, number).pipe(Effect.orDie);
        const row = yield* store.getProject(project.projectId).pipe(Effect.orDie);
        if (Option.isNone(task) || Option.isNone(row)) {
          return yield* new FactoryRequestError({
            reason: "not-found",
            message: "This task does not exist in this project.",
          });
        }
        const branch =
          task.value.attempt === 0
            ? null
            : taskBranch(`${row.value.taskPrefix}-${task.value.number}`, task.value.attempt);
        // A task that started from the remote's base (D47) is measured against it.
        const diffBase =
          branch === null
            ? task.value.baseBranch
            : diffBaseOf(
                (yield* git(project.workspaceRoot, [
                  "config",
                  "--get",
                  startedOnBlockersKey(branch),
                ]))?.trim() ?? "",
                task.value.baseBranch,
              );
        const range = branch === null ? null : diffRangeOf(diffBase, branch);
        // While the worktree is there it holds the latest work, committed or not.
        const worktree =
          branch === null
            ? null
            : worktreePathOf(path, config.worktreesDir, {
                root: project.workspaceRoot,
                projectId: project.projectId,
                branch,
              });
        const hasWorktree =
          worktree !== null &&
          (yield* fileSystem
            .exists(path.join(worktree, ".git"))
            .pipe(Effect.orElseSucceed(() => false)));
        const live =
          range !== null && worktree !== null && hasWorktree
            ? yield* worktreeDiff(project.workspaceRoot, worktree, diffBase)
            : null;
        const numstat =
          live !== null
            ? live.numstat
            : range === null
              ? null
              : yield* git(project.workspaceRoot, [...DIFF, ...NUMSTAT, range]);
        const patch =
          live !== null
            ? live.patch
            : range === null
              ? null
              : yield* git(project.workspaceRoot, [...DIFF, range]);
        const files = (numstat ?? "")
          .split("\0")
          .filter((line) => line.trim().length > 0)
          .map((line) => {
            const [additions = "0", deletions = "0", ...path] = line.split("\t");
            return {
              path: path.join("\t"),
              additions: Number(additions) || 0,
              deletions: Number(deletions) || 0,
            };
          });
        const opened = yield* runs
          .lastRunEvent(task.value.taskId, ["pr.opened"])
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const ended = yield* runs
          .lastRunEvent(task.value.taskId, ["pr.merged", "pr.closed"])
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const pullRequestOf = Effect.fn("FactoryChanges.pullRequest")(function* (event: {
          readonly data: unknown;
        }) {
          const data = event.data as { readonly number: number; readonly url: string };
          const match = PULL_URL.exec(data.url);
          const detail = yield* pullRequests
            .detail({
              projectId: project.projectId,
              ...(match?.[1] === undefined ? {} : { host: match[1] }),
              repository: match?.[2] ?? "",
              number: data.number,
            })
            .pipe(Effect.option);
          return {
            number: data.number,
            url: data.url,
            ...(match?.[2] === undefined ? {} : { repository: match[2] }),
            ...(match?.[1] === undefined ? {} : { host: match[1] }),
            title: Option.match(detail, {
              onNone: () => `${row.value.taskPrefix}-${task.value.number} ${task.value.title}`,
              onSome: (found) => found.title,
            }),
            state: Option.match(detail, {
              onNone: () =>
                Option.match(ended, {
                  onNone: () => "open" as const,
                  onSome: (end) =>
                    end.kind === "pr.merged" ? ("merged" as const) : ("closed" as const),
                }),
              onSome: (found) => found.state,
            }),
            checks: Option.match(detail, {
              onNone: () => [],
              onSome: (found) =>
                found.checks.map((check) => ({ name: check.name, status: check.status })),
            }),
          };
        });
        const pullRequest = Option.isNone(opened) ? null : yield* pullRequestOf(opened.value);
        return {
          branch,
          baseBranch: task.value.baseBranch,
          files,
          patch: (patch ?? "").slice(0, PATCH_LIMIT),
          truncated: (patch ?? "").length > PATCH_LIMIT,
          worktreePath: hasWorktree ? worktree : null,
          pullRequest,
        };
      }),
    });
  }),
);

/** A git command's output, or null when it failed. */
const gitOutput = (
  runner: ProcessRunner["Service"],
  cwd: string,
  args: ReadonlyArray<string>,
  options: { readonly env?: NodeJS.ProcessEnv; readonly stdin?: string } = {},
) =>
  runner
    .run({
      command: "git",
      args,
      cwd,
      outputMode: "truncate",
      maxOutputBytes: PATCH_LIMIT * 2,
      ...options,
    })
    .pipe(
      Effect.map((output) => (Number(output.code ?? 1) === 0 ? output.stdout : null)),
      Effect.orElseSucceed(() => null),
    );

/**
 * A worktree's changes against its base, uncommitted and new files included. New files are
 * marked intent-to-add in a copy of the worktree's index, so one diff lists them as any other
 * change and the worktree's own index is never written.
 */
export const worktreeDiffOf = Effect.fn("FactoryChanges.worktreeDiff")(function* (
  tools: {
    readonly runner: ProcessRunner["Service"];
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
  },
  worktree: string,
  base: string,
  /** Which git folders to use, when the worktree's own `.git` pointer is not to be trusted. */
  gitEnv: Readonly<Record<string, string>> = {},
) {
  const { runner, fileSystem, path } = tools;
  const git = (args: ReadonlyArray<string>, options?: Parameters<typeof gitOutput>[3]) =>
    gitOutput(runner, worktree, args, { ...options, env: { ...gitEnv, ...options?.env } });
  const mergeBase = (yield* git(["merge-base", base, "HEAD"]))?.trim();
  if (mergeBase === undefined || mergeBase.length === 0) return null;
  const scratch = yield* fileSystem
    .makeTempDirectoryScoped({ prefix: "t3-factory-index-" })
    .pipe(Effect.option);
  if (Option.isNone(scratch)) return null;
  const index = path.join(scratch.value, "index");
  const own = (yield* git(["rev-parse", "--path-format=absolute", "--git-path", "index"]))?.trim();
  // A copy keeps the index's file stats, so the diff does not hash every tracked file again.
  const copied =
    own !== undefined &&
    (yield* fileSystem.copyFile(own, index).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ));
  const env = { GIT_INDEX_FILE: index, GIT_LITERAL_PATHSPECS: "1" };
  if (!copied && (yield* git(["read-tree", "HEAD"], { env })) === null) return null;
  const listed = yield* git(["ls-files", "--others", "--exclude-standard", "-z"], { env });
  const untracked = (listed ?? "")
    .split("\0")
    .filter((file) => file.length > 0)
    .slice(0, NEW_FILES_LIMIT);
  if (untracked.length > 0) {
    const add = ["add", "--intent-to-add", "--pathspec-from-file=-", "--pathspec-file-nul"];
    const added = yield* git(add, { env, stdin: untracked.join("\0") });
    // git adds none when one path fails (a file the agent removed meanwhile), so each goes alone.
    if (added === null) {
      for (const file of untracked) {
        yield* git(["add", "--intent-to-add", "--", file], { env });
      }
    }
  }
  const numstat = (yield* git([...DIFF, ...NUMSTAT, mergeBase], { env })) ?? "";
  const patch = (yield* git([...DIFF, mergeBase], { env })) ?? "";
  return { numstat, patch };
}, Effect.scoped);

/** The task's diff range, or null when the base is not a plain branch name. */
export function diffRangeOf(base: string, branch: string): string | null {
  return /^[\w./][\w./-]*$/.test(base) && !base.includes("..") ? `${base}...${branch}` : null;
}
