import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as PullRequests from "../../pullRequest/PullRequestService.ts";
import { ProcessRunner } from "../../processRunner.ts";
import * as FactoryForge from "./FactoryForge.ts";

it.effect("opens a task's pull request against its base branch, as a draft when asked", () =>
  Effect.gen(function* () {
    const opened: Array<Parameters<GitManager.GitManager["Service"]["createPullRequest"]>[0]> = [];
    const actions: Array<string> = [];
    const layer = FactoryForge.layer.pipe(
      Layer.provide(NodeServices.layer),
      Layer.provide(
        Layer.mock(GitWorkflow.GitWorkflowService)({
          runStackedAction: (input) => {
            actions.push(input.action);
            return Effect.succeed({
              commit: { commitSha: "abc123" },
              push: { status: "pushed" },
            } as never);
          },
        }),
      ),
      Layer.provide(
        Layer.mock(GitManager.GitManager)({
          createPullRequest: (input) => {
            opened.push(input);
            return Effect.succeed({
              status: "created",
              url: "https://github.com/owner/repo/pull/7",
              number: 7,
              baseBranch: input.baseBranch ?? "",
              headBranch: "factory/sh-1-a1",
              title: input.title,
            });
          },
        }),
      ),
      Layer.provide(Layer.mock(PullRequests.PullRequestService)({})),
      Layer.provide(Layer.mock(ProcessRunner)({})),
    );
    const result = yield* Effect.gen(function* () {
      const forge = yield* FactoryForge.FactoryForge;
      return yield* forge.open({
        projectId: ProjectId.make("project-1"),
        actionId: "a-1",
        round: 0,
        worktree: "/tmp/worktree",
        branch: "factory/sh-1-a1",
        baseBranch: "develop",
        title: "SH-1 Export",
        body: "The task's description.",
        draft: true,
        existing: null,
      });
    }).pipe(Effect.provide(layer));
    assert.deepEqual(actions, ["commit_push"]);
    assert.deepEqual(
      opened.map((input) => [input.baseBranch, input.draft, input.body]),
      [["develop", true, "The task's description."]],
    );
    assert.equal(result.number, 7);
  }),
);

it.effect("comments from people without write access come back apart from the agents' work", () =>
  Effect.gen(function* () {
    const asked: Array<string> = [];
    const permission: Record<string, string> = { owner: "admin", dev: "write", visitor: "read" };
    const comment = (id: string, login: string | null) => ({
      id,
      author: login === null ? null : { login },
      body: `comment ${id}`,
      path: null,
      url: `https://github.com/owner/repo/pull/7#${id}`,
    });
    const layer = FactoryForge.layer.pipe(
      Layer.provide(NodeServices.layer),
      Layer.provide(Layer.mock(GitWorkflow.GitWorkflowService)({})),
      Layer.provide(Layer.mock(GitManager.GitManager)({})),
      Layer.provide(
        Layer.mock(PullRequests.PullRequestService)({
          detail: () => Effect.succeed({ state: "open" } as never),
          activity: () =>
            Effect.succeed({
              comments: [
                comment("c-1", "owner"),
                comment("c-2", "visitor"),
                comment("c-3", "dev"),
                comment("c-4", null),
                comment("c-5", "visitor"),
                comment("c-6", "ghost"),
                comment("c-7", "unreadable"),
              ],
              reviewThreads: [],
            } as never),
        }),
      ),
      Layer.provide(
        Layer.mock(ProcessRunner)({
          run: (input) => {
            const route = input.args?.[1] ?? "";
            asked.push(route);
            const login = /collaborators\/([^/]+)\/permission/.exec(route)?.[1];
            const answer = login === undefined ? undefined : permission[login];
            // A login GitHub does not know is a 404; anything else failing is a read that failed.
            return Effect.succeed({
              stdout: answer === undefined ? "" : `${answer}\n`,
              stderr:
                answer !== undefined
                  ? ""
                  : login === "ghost"
                    ? "gh: Not Found (HTTP 404)"
                    : "gh: Bad Gateway (HTTP 502)",
              code: answer === undefined ? 1 : 0,
            } as never);
          },
        }),
      ),
    );
    const look = yield* Effect.gen(function* () {
      const forge = yield* FactoryForge.FactoryForge;
      return yield* forge.look(
        ProjectId.make("project-1"),
        { number: 7, url: "https://github.com/owner/repo/pull/7", commit: null, pushed: true },
        [],
      );
    }).pipe(Effect.provide(layer));
    assert.deepEqual(
      look.comments.map((c) => c.id),
      ["c-1", "c-3"],
    );
    assert.deepEqual(
      (look.outside ?? []).map((c) => c.id),
      ["c-2", "c-4", "c-5", "c-6"],
    );
    // A comment whose author's access could not be read waits for the next look, in neither list.
    // GitHub is asked about the repository, once per person.
    assert.deepEqual(asked, [
      "repos/owner/repo/collaborators/owner/permission",
      "repos/owner/repo/collaborators/visitor/permission",
      "repos/owner/repo/collaborators/dev/permission",
      "repos/owner/repo/collaborators/ghost/permission",
      "repos/owner/repo/collaborators/unreadable/permission",
    ]);
  }),
);

it("reads a commit's CI as failed, running, passed or none, in that order of weight", () => {
  const run = (name: string, status: string | null, conclusion: string | null) => ({
    name,
    status,
    conclusion,
  });
  assert.deepStrictEqual(
    FactoryForge.ciStandingOf([
      run("lint", "COMPLETED", "SUCCESS"),
      run("tests", "COMPLETED", "FAILURE"),
      run("e2e", "IN_PROGRESS", null),
    ]),
    { state: "failed", names: ["tests"] },
  );
  assert.deepStrictEqual(
    FactoryForge.ciStandingOf([
      run("lint", "COMPLETED", "SUCCESS"),
      run("deploy", null, "pending"),
    ]),
    { state: "running", names: ["deploy"] },
  );
  assert.deepStrictEqual(FactoryForge.ciStandingOf([run("e2e", "queued", null)]), {
    state: "running",
    names: ["e2e"],
  });
  assert.deepStrictEqual(
    FactoryForge.ciStandingOf([run("lint", "completed", "success"), run("docs", null, "skipped")]),
    { state: "passed", names: [] },
  );
  // A repository with no CI is not green: level 3 needs CI to have passed (D48).
  assert.deepStrictEqual(FactoryForge.ciStandingOf([]), { state: "none", names: [] });
});

it.effect(
  "merges only when GitHub says the branch rules allow it now, pinned to the head and by the project's method",
  () =>
    Effect.gen(function* () {
      const merges: Array<Parameters<PullRequests.PullRequestService["Service"]["runAction"]>[0]> =
        [];
      const mergeState = { value: "BLOCKED" };
      const layer = FactoryForge.layer.pipe(
        Layer.provide(NodeServices.layer),
        Layer.provide(Layer.mock(GitWorkflow.GitWorkflowService)({})),
        Layer.provide(Layer.mock(GitManager.GitManager)({})),
        Layer.provide(
          Layer.mock(PullRequests.PullRequestService)({
            detail: () =>
              Effect.succeed({
                state: merges.length === 0 ? "open" : "merged",
                headSha: "c2",
                mergeCommitSha: "m-1",
                capabilities: { mergeMethods: ["merge", "squash", "rebase"] },
                mergeCapabilities: { merge: true, squash: true, rebase: false },
              } as never),
            runAction: (input) => {
              merges.push(input);
              return Effect.undefined;
            },
          }),
        ),
        Layer.provide(
          Layer.mock(ProcessRunner)({
            run: () =>
              Effect.succeed({
                stdout: JSON.stringify({
                  isDraft: false,
                  mergeable: "MERGEABLE",
                  mergeStateStatus: mergeState.value,
                }),
                stderr: "",
                code: 0,
              } as never),
          }),
        ),
      );
      const pullRequest = {
        number: 7,
        url: "https://github.com/owner/repo/pull/7",
        commit: null,
        pushed: true,
      };
      const merge = Effect.flatMap(FactoryForge.FactoryForge, (forge) =>
        forge.merge(ProjectId.make("project-1"), pullRequest, "c2", "squash"),
      ).pipe(Effect.provide(layer));
      // An owner with admin rights could merge past the rules; the factory never does.
      const blocked = yield* merge;
      assert.deepEqual(blocked, {
        merged: false,
        detail: "the repository's branch rules do not allow the merge now (blocked)",
      });
      assert.lengthOf(merges, 0);
      mergeState.value = "CLEAN";
      assert.deepEqual(yield* merge, { merged: true, commit: "m-1" });
      assert.deepEqual(
        merges.map((input) => [input.action, input.mergeMethod, input.expectedHeadSha]),
        [["merge", "squash", "c2"]],
      );
      // Asked again after a lost reply: its own merge, on the head it asked for, is found done.
      const again = Effect.flatMap(FactoryForge.FactoryForge, (forge) =>
        forge.merge(ProjectId.make("project-1"), pullRequest, "c2", "squash"),
      ).pipe(Effect.provide(layer));
      assert.deepEqual(yield* again, { merged: true, commit: "m-1" });
      // A merge of a head it never asked for is someone else's.
      const other = Effect.flatMap(FactoryForge.FactoryForge, (forge) =>
        forge.merge(ProjectId.make("project-1"), pullRequest, "c9", "squash"),
      ).pipe(Effect.provide(layer));
      assert.deepEqual(yield* other, { merged: false, detail: "someone else merged it" });
      assert.lengthOf(merges, 1);
    }),
);

it("reads GitHub's merge state as what the repository's own rules allow", () => {
  assert.strictEqual(FactoryForge.protectionOf("CLEAN", "MERGEABLE", false), "allowed");
  assert.strictEqual(FactoryForge.protectionOf("UNSTABLE", "MERGEABLE", false), "allowed");
  assert.strictEqual(FactoryForge.protectionOf("BLOCKED", "MERGEABLE", false), "blocked");
  assert.strictEqual(FactoryForge.protectionOf("BEHIND", "MERGEABLE", false), "behind");
  assert.strictEqual(FactoryForge.protectionOf("DIRTY", "CONFLICTING", false), "conflict");
  assert.strictEqual(FactoryForge.protectionOf("CLEAN", "MERGEABLE", true), "draft");
  assert.strictEqual(FactoryForge.protectionOf(null, null, false), "unknown");
});
