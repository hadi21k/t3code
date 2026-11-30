import { ProjectId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as PullRequests from "../../pullRequest/PullRequestService.ts";
import * as FactoryForge from "./FactoryForge.ts";

it.effect("opens a task's pull request against its base branch, as a draft when asked", () =>
  Effect.gen(function* () {
    const opened: Array<Parameters<GitManager.GitManager["Service"]["createPullRequest"]>[0]> = [];
    const actions: Array<string> = [];
    const layer = FactoryForge.layer.pipe(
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
