/**
 * A task of an objective starts on top of the work it waits on (D47). Its blockers' pull requests
 * merged into the base on the forge, but the project's checkout may not have them yet, so the
 * task's new branch merges each blocker's branch first: the same content the merged base holds.
 */

import type { FactoryTaskId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProcessRunner } from "../../processRunner.ts";
import type { FactoryStore } from "../FactoryStore.ts";
import type { CommitIdentity } from "../run/FactoryStepPort.ts";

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

/**
 * Merges each blocker branch the repository has into the worktree's branch, in order. On a
 * conflict the merge is undone and the branch it stopped on is named.
 */
export const startOnBlockers = Effect.fn("FactoryObjectives.startOnBlockers")(function* (
  runner: ProcessRunner["Service"],
  worktree: string,
  branches: ReadonlyArray<string>,
  identity: CommitIdentity,
) {
  const git = (args: ReadonlyArray<string>) =>
    runner
      .run({ command: "git", args, cwd: worktree })
      .pipe(Effect.map((out) => ({ ok: Number(out.code ?? 1) === 0, err: out.stderr.trim() })));
  const merged: Array<string> = [];
  for (const branch of branches) {
    const found = yield* git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    if (!found.ok) continue;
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
      return { merged, conflict: branch };
    }
    merged.push(branch);
  }
  return { merged, conflict: null };
});
