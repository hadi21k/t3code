/**
 * A task of an objective starts on top of the work it waits on (D47): from the remote's base,
 * which holds its blockers' merged work however the forge merged it, or, with no reachable
 * remote, by merging each blocker's branch into its own.
 */

import type { FactoryTaskId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProcessRunner } from "../../processRunner.ts";
import type { FactoryStore } from "../FactoryStore.ts";
import type { CommitIdentity } from "../run/FactoryStepPort.ts";

/**
 * Set on a task's branch once it started on its blockers' work: the remote base it started from,
 * or `merged` when it merged their branches.
 */
export const startedOnBlockersKey = (branch: string) => `branch.${branch}.t3-started-on-blockers`;

/** What a task's change is measured against: the remote base it started from, else its base. */
export const diffBaseOf = (started: string, base: string) =>
  started.length > 0 && started !== "merged" ? started : base;

/** The branches of the tasks a task waits on, in its order; none for a task of its own. */
export const blockerBranchesOf = Effect.fn("FactoryObjectives.blockerBranches")(function* (
  store: FactoryStore["Service"],
  taskId: FactoryTaskId,
) {
  const task = yield* store.getTask(taskId);
  if (Option.isNone(task) || task.value.objective === null) return [];
  const project = yield* store.getProject(task.value.projectId);
  const prefix = Option.getOrUndefined(project)?.taskPrefix ?? "T";
  const branches: Array<string> = [];
  for (const blockerId of task.value.objective.blockedBy) {
    const blocker = yield* store.getTask(blockerId);
    if (Option.isNone(blocker) || blocker.value.state === "archived") continue;
    branches.push(
      `factory/${prefix}-${blocker.value.number}-a${Math.max(1, blocker.value.attempt)}`.toLowerCase(),
    );
  }
  return branches;
});

type Git = (
  args: ReadonlyArray<string>,
) => Effect.Effect<{ readonly ok: boolean; readonly out: string; readonly err: string }>;

const gitIn =
  (runner: ProcessRunner["Service"], cwd: string): Git =>
  (args) =>
    runner.run({ command: "git", args, cwd, timeout: "2 minutes" }).pipe(
      Effect.map((out) => ({
        ok: Number(out.code ?? 1) === 0,
        out: out.stdout.trim(),
        err: out.stderr.trim(),
      })),
      Effect.orElseSucceed(() => ({ ok: false, out: "", err: "" })),
    );

/**
 * The base's remote branch, fetched now, when the base tracks a remote that answers; null when
 * it has none or the fetch failed.
 */
export const remoteBaseOf = Effect.fn("FactoryObjectives.remoteBase")(function* (
  runner: ProcessRunner["Service"],
  root: string,
  base: string,
) {
  const git = gitIn(runner, root);
  const tracked = yield* git(["config", "--get", `branch.${base}.remote`]);
  const remote = tracked.ok && tracked.out.length > 0 ? tracked.out : "origin";
  const remotes = yield* git(["remote"]);
  if (!remotes.ok || !remotes.out.split("\n").includes(remote)) return null;
  const fetched = yield* git(["fetch", "--quiet", remote, base]);
  if (!fetched.ok) return null;
  const ref = `refs/remotes/${remote}/${base}`;
  const found = yield* git(["rev-parse", "--verify", "--quiet", ref]);
  return found.ok ? `${remote}/${base}` : null;
});

/**
 * Merges each blocker branch into the worktree's branch, in order, skipping one it already
 * holds. A blocker branch the repository lacks, or a conflict, stops it and is named; a
 * conflicting merge is undone.
 */
export const startOnBlockers = Effect.fn("FactoryObjectives.startOnBlockers")(function* (
  runner: ProcessRunner["Service"],
  worktree: string,
  branches: ReadonlyArray<string>,
  identity: CommitIdentity,
) {
  const git = gitIn(runner, worktree);
  const merged: Array<string> = [];
  for (const branch of branches) {
    const found = yield* git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    if (!found.ok) return { merged, stopped: { branch, why: "missing" as const } };
    if ((yield* git(["merge-base", "--is-ancestor", branch, "HEAD"])).ok) continue;
    const merge = yield* git([
      "-c",
      `user.name=${identity.name}`,
      "-c",
      `user.email=${identity.email}`,
      "merge",
      "--no-edit",
      "--no-verify",
      branch,
    ]);
    if (!merge.ok) {
      yield* git(["merge", "--abort"]);
      return { merged, stopped: { branch, why: "conflict" as const } };
    }
    merged.push(branch);
  }
  return { merged, stopped: null };
});
