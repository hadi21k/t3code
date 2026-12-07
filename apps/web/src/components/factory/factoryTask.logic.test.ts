import { ThreadId, type FactoryOpenQuestion, type FactoryStageResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  factoryAnswerNeedsComment,
  factoryCancelState,
  factoryPermissionThread,
  factoryQuestionChoices,
  factoryQuestionSource,
  factoryTaskEnvironmentName,
} from "./factoryTask.logic";

const question = (
  kind: FactoryOpenQuestion["kind"],
  choices: FactoryOpenQuestion["choices"],
): FactoryOpenQuestion => ({
  name: "spec-gate",
  kind,
  title: "Approve the specification",
  choices,
  askedAt: "2026-01-01T00:00:00.000Z",
});

const stage = (resultId: number, threadId: string | null): FactoryStageResult => ({
  resultId,
  stage: "spec",
  title: "Specification",
  kind: "agent",
  iteration: 1,
  outcome: "pass",
  summary: "",
  threadId: threadId === null ? null : ThreadId.make(threadId),
  requestedRuntimeMode: null,
  runtimeMode: null,
  endedAt: "2026-01-01T00:00:00.000Z",
});

describe("factoryCancelState", () => {
  it("offers cancel while a run works or waits on the owner", () => {
    expect(factoryCancelState({ column: "working", pullRequest: null }, "run-1")).toBe("allowed");
    expect(factoryCancelState({ column: "needs-you", pullRequest: null }, "run-1")).toBe("allowed");
  });

  it("says why once the pull request is open, as the server refuses then", () => {
    expect(factoryCancelState({ column: "in-review", pullRequest: null }, "run-1")).toBe(
      "pull-request-open",
    );
    expect(
      factoryCancelState(
        {
          column: "needs-you",
          pullRequest: { number: 4, url: "https://x/pull/4", state: "open", checks: "none" },
        },
        "run-1",
      ),
    ).toBe("pull-request-open");
  });

  it("offers cancel while a merged run watches the base branch, which only ends the watch", () => {
    expect(
      factoryCancelState(
        {
          column: "in-review",
          pullRequest: { number: 4, url: "https://x/pull/4", state: "merged", checks: "none" },
        },
        "run-1",
      ),
    ).toBe("allowed");
  });

  it("hides cancel without a run or after it ended", () => {
    expect(factoryCancelState({ column: "ready", pullRequest: null }, null)).toBe("hidden");
    expect(factoryCancelState({ column: "done", pullRequest: null }, "run-1")).toBe("hidden");
    expect(factoryCancelState({ column: "backlog", pullRequest: null }, "run-1")).toBe("hidden");
  });
});

describe("factoryAnswerNeedsComment", () => {
  it("asks for words to request changes, reject or answer, and not to approve", () => {
    expect(factoryAnswerNeedsComment({ value: "approve", requireReason: false })).toBe(false);
    expect(factoryAnswerNeedsComment({ value: "request-changes", requireReason: false })).toBe(
      true,
    );
    expect(factoryAnswerNeedsComment({ value: "reject", requireReason: false })).toBe(true);
    expect(factoryAnswerNeedsComment({ value: "answer", requireReason: false })).toBe(true);
    expect(factoryAnswerNeedsComment({ value: "approve", requireReason: true })).toBe(true);
  });
});

describe("factoryQuestionChoices", () => {
  it("puts approve first and reject last, whatever order the server sent", () => {
    const choices = factoryQuestionChoices(
      question("gate", [
        { value: "reject", requireReason: true },
        { value: "approve", requireReason: false },
        { value: "request-changes", requireReason: true },
      ]),
    );
    expect(choices.map((choice) => choice.value)).toEqual(["approve", "request-changes", "reject"]);
  });

  it("gives a question with no choices a written answer", () => {
    expect(factoryQuestionChoices(question("question", []))).toEqual([
      { value: "answer", requireReason: true },
    ]);
  });
});

describe("factoryQuestionSource", () => {
  it("is the newest stage when it ran an agent thread", () => {
    expect(factoryQuestionSource([stage(1, "t-1"), stage(2, "t-2")])?.resultId).toBe(2);
    // Checks failing after Build asks on behalf of Checks, which has no thread.
    expect(factoryQuestionSource([stage(1, "t-1"), stage(2, "t-2"), stage(3, null)])).toBeNull();
    expect(factoryQuestionSource([stage(1, null)])).toBeNull();
  });
});

describe("factoryPermissionThread", () => {
  const entry = (kind: string, threadId: string | null, stage: string, requestId = "r-1") => ({
    sequence: 1,
    at: "2026-01-01T00:00:00.000Z",
    kind,
    actor: "agent" as const,
    tone: "warn" as const,
    text: "",
    link: threadId === null ? null : { threadId: ThreadId.make(threadId) },
    data: { stage, requestId },
  });
  const pipeline = [
    {
      stage: "build",
      title: "Build",
      kind: "agent" as const,
      state: "now" as const,
      iterations: 1,
    },
  ];

  it("is the newest asking stage's thread, named by its pipeline title", () => {
    expect(
      factoryPermissionThread(
        [entry("permission.asked", "t-1", "build"), entry("stage.started", "t-2", "build")],
        pipeline,
      ),
    ).toEqual({ threadId: "t-1", title: "Build" });
    expect(factoryPermissionThread([entry("stage.started", "t-2", "build")], pipeline)).toBeNull();
  });

  it("skips an ask already answered, for the one still open", () => {
    expect(
      factoryPermissionThread(
        [
          entry("permission.asked", "t-1", "build", "r-1"),
          entry("permission.asked", "t-2", "build", "r-2"),
          entry("permission.answered", "t-2", "build", "r-2"),
        ],
        pipeline,
      )?.threadId,
    ).toBe("t-1");
  });
});

describe("factoryTaskEnvironmentName", () => {
  // The server once named itself by its host, which in a container is a machine id.
  const hostId = "ca3f52c6222c";
  const server = { environmentId: "env-1", label: "server" };

  it("shows nothing with one environment, so the raw host id never reaches the page", () => {
    expect(factoryTaskEnvironmentName("env-1", [server])).toBeNull();
    expect(factoryTaskEnvironmentName("env-1", [])).toBeNull();
  });

  it("names the task's environment as T3 Code does when there are several", () => {
    const laptop = { environmentId: "env-2", label: "Laptop" };
    expect(factoryTaskEnvironmentName("env-1", [server, laptop])).toBe("server");
    expect(factoryTaskEnvironmentName("env-1", [server, laptop])).not.toBe(hostId);
    expect(factoryTaskEnvironmentName("env-3", [server, laptop])).toBeNull();
  });
});
