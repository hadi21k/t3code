#!/usr/bin/env node
// Takes upstream T3 Code's main into this fork's main and runs the fast checks; never pushes.
// Fails when docs/operations/fork-touch-points.txt and the fork's real diff disagree, so that
// list stays the one place merge conflicts come from. See docs/operations/fork.md.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const UPSTREAM_URL = "https://github.com/pingdotgg/t3code.git";

/** Whether a remote URL names upstream T3 Code on GitHub, in any of git's HTTPS or SSH spellings. */
export function isUpstreamUrl(url: string): boolean {
  const repository = url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .replace(/^(?:https:\/\/|ssh:\/\/git@|git@)github\.com[:/]/, "");
  return repository.toLowerCase() === "pingdotgg/t3code";
}

export const TOUCH_POINTS_FILE = "docs/operations/fork-touch-points.txt";

export class ForkSyncError extends Schema.TaggedError<ForkSyncError>()("ForkSyncError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** Upstream files the fork changes but does not list, and listed files it no longer changes. */
export function compareTouchPoints(listText: string, changedFiles: ReadonlyArray<string>) {
  const listed = new Set(
    listText
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#")),
  );
  const changed = new Set(changedFiles.map((file) => file.trim()).filter((file) => file !== ""));
  return {
    changedCount: changed.size,
    missing: [...changed].filter((file) => !listed.has(file)).toSorted(),
    extra: [...listed].filter((file) => !changed.has(file)).toSorted(),
  };
}

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );

const capture = Effect.fn("forkSync.capture")(function* (
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Attached, with the terminal's stdin, so git can still ask for a password or key passphrase.
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, { cwd, detached: false, stdin: "inherit" }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [collect(child.stdout), collect(child.stderr), child.exitCode.pipe(Effect.map(Number))],
    { concurrency: "unbounded" },
  );
  return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode };
}, Effect.scoped);

const git = Effect.fn("forkSync.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const result = yield* capture(cwd, "git", args);
  if (result.exitCode !== 0) {
    return yield* new ForkSyncError({
      reason: `git ${args.join(" ")} failed: ${result.stderr || result.stdout}`,
    });
  }
  return result.stdout;
});

const runVisible = Effect.fn("forkSync.runVisible")(function* (
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
) {
  yield* Effect.log(`$ ${command} ${args.join(" ")}`);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      cwd,
      detached: false,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  return Number(yield* child.exitCode);
}, Effect.scoped);

const ensureUpstream = Effect.fn("forkSync.ensureUpstream")(function* (root: string) {
  const current = yield* capture(root, "git", ["remote", "get-url", "upstream"]);
  if (current.exitCode !== 0) {
    yield* git(root, ["remote", "add", "upstream", UPSTREAM_URL]);
    yield* Effect.log(`Added remote upstream -> ${UPSTREAM_URL}`);
  } else if (!isUpstreamUrl(current.stdout)) {
    return yield* new ForkSyncError({
      reason: `Remote upstream points at ${current.stdout}, expected ${UPSTREAM_URL}.`,
    });
  }
  yield* git(root, ["fetch", "--quiet", "upstream", "main"]);
});

const checkTouchPoints = Effect.fn("forkSync.checkTouchPoints")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const listText = yield* fs.readFileString(path.join(root, TOUCH_POINTS_FILE));
  // Modified, deleted or renamed upstream files; files only the fork adds are not touch points.
  const diff = yield* git(root, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--name-only",
    "--diff-filter=MDR",
    "upstream/main...HEAD",
  ]);
  const { changedCount, missing, extra } = compareTouchPoints(listText, diff.split("\n"));
  if (missing.length > 0 || extra.length > 0) {
    return yield* new ForkSyncError({
      reason: [
        missing.length > 0
          ? `Changed upstream files missing from ${TOUCH_POINTS_FILE}:\n${missing.join("\n")}`
          : "",
        extra.length > 0
          ? `Listed in ${TOUCH_POINTS_FILE} but unchanged from upstream:\n${extra.join("\n")}`
          : "",
      ]
        .filter((part) => part !== "")
        .join("\n"),
    });
  }
  yield* Effect.log(
    `Touch points: ${changedCount} upstream files changed, all listed in ${TOUCH_POINTS_FILE}`,
  );
});

/** Brings the local branch up to origin's so the merge result can be pushed without a force. */
const catchUpWithOrigin = Effect.fn("forkSync.catchUpWithOrigin")(function* (
  root: string,
  branch: string,
) {
  const listed = yield* capture(root, "git", [
    "ls-remote",
    "--exit-code",
    "--heads",
    "origin",
    branch,
  ]);
  // Exit 2 is git's "no such ref"; any other failure (auth, network) must stop the sync.
  if (listed.exitCode === 2) {
    yield* Effect.log(`origin has no ${branch}; merging into the local branch only.`);
    return;
  }
  if (listed.exitCode !== 0) {
    return yield* new ForkSyncError({
      reason: `Cannot reach origin: ${listed.stderr || listed.stdout}`,
    });
  }
  yield* git(root, [
    "fetch",
    "--quiet",
    "origin",
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ]);
  const behind = Number(yield* git(root, ["rev-list", "--count", `HEAD..origin/${branch}`]));
  const ahead = Number(yield* git(root, ["rev-list", "--count", `origin/${branch}..HEAD`]));
  if (behind > 0 && ahead > 0) {
    return yield* new ForkSyncError({
      reason: `Local ${branch} and origin/${branch} have diverged (${ahead} and ${behind} commits). Reconcile them first.`,
    });
  }
  if (behind > 0) yield* git(root, ["merge", "--ff-only", `origin/${branch}`]);
});

export const forkSync = Effect.fn("forkSync")(function* (input: {
  readonly branch: string;
  readonly check: boolean;
}) {
  const root = yield* RepoRoot;
  yield* ensureUpstream(root);
  if (input.check) return yield* checkTouchPoints(root);

  const dirty = yield* git(root, ["status", "--porcelain", "--untracked-files=no"]);
  if (dirty !== "") {
    return yield* new ForkSyncError({
      reason: "The working tree has uncommitted changes; commit or stash them first.",
    });
  }
  if ((yield* git(root, ["branch", "--show-current"])) !== input.branch) {
    const switched = yield* capture(root, "git", ["switch", "--quiet", input.branch]);
    if (switched.exitCode !== 0) {
      return yield* new ForkSyncError({
        reason: `Cannot switch to ${input.branch}: ${switched.stderr}\nWhen ${input.branch} is checked out in another worktree, run this from that worktree.`,
      });
    }
  }
  yield* catchUpWithOrigin(root, input.branch);

  const lacking = Number(yield* git(root, ["rev-list", "--count", "HEAD..upstream/main"]));
  yield* Effect.log(
    `On ${input.branch} at ${yield* git(root, ["rev-parse", "--short", "HEAD"])}; upstream/main has ${lacking} commits it lacks`,
  );
  if (
    lacking > 0 &&
    (yield* runVisible(root, "git", ["merge", "--no-edit", "upstream/main"])) !== 0
  ) {
    const conflicted = yield* git(root, ["diff", "--name-only", "--diff-filter=U"]);
    return yield* new ForkSyncError({
      reason:
        conflicted !== ""
          ? `Merge conflicts: resolve them (the fork's edits are listed in ${TOUCH_POINTS_FILE}), commit, then run node scripts/fork-sync.ts --check and vp run check:changed upstream/main.`
          : "git merge upstream/main failed before merging anything; see git's message above.",
    });
  }

  yield* checkTouchPoints(root);
  for (const args of [["i"], ["run", "check:changed", "upstream/main"]]) {
    if ((yield* runVisible(root, "vp", args)) !== 0) {
      return yield* new ForkSyncError({ reason: `vp ${args.join(" ")} failed.` });
    }
  }
  yield* Effect.log(
    `Synced ${input.branch} with upstream/main at ${yield* git(root, ["rev-parse", "--short", "upstream/main"])}. Push it with: git push origin ${input.branch}`,
  );
});

const command = Command.make(
  "fork-sync",
  {
    branch: Flag.String("branch").pipe(
      Flag.withDescription("Branch to merge upstream/main into."),
      Flag.withDefault("main"),
    ),
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Only compare the touch-point list with the fork's diff."),
      Flag.withDefault(false),
    ),
  },
  forkSync,
).pipe(Command.withDescription("Merge upstream T3 Code into this fork and run the fast checks."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
