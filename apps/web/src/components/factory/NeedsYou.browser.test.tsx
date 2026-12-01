import { Atom } from "effect/reactivity";
import {
  EnvironmentId,
  type FactoryCard as FactoryCardData,
  type FactoryOpenQuestion,
  FactoryTaskId,
  ProjectId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { FactoryNeedsYou } from "./FactoryNeedsYou";

const environmentId = EnvironmentId.make("host");

const card: FactoryCardData = {
  taskId: FactoryTaskId.make("task-7"),
  projectId: ProjectId.make("shop"),
  number: 7,
  key: "SH-7",
  title: "Show stock on the product page",
  priority: "normal",
  labels: [],
  column: "needs-you",
  stageLabel: "Waiting for your approval",
  queuePosition: null,
  attention: null,
  failed: false,
  criteria: { passed: 0, total: 0 },
  pullRequest: null,
  waitingUntil: null,
  revision: 3,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const gate: FactoryOpenQuestion = {
  name: "spec-gate",
  kind: "gate",
  title: "Approve the specification",
  choices: [
    { value: "approve", requireReason: false },
    { value: "request-changes", requireReason: true },
    { value: "reject", requireReason: true },
  ],
  askedAt: "2026-01-01T00:00:00.000Z",
};

const state = vi.hoisted(() => ({ answers: [] as Array<unknown>, said: [] as Array<string> }));
const allowed = Atom.make(true);

vi.mock(import("~/state/factory"), () => ({
  factory: {
    answerApproval: { permissionAtom: () => allowed } as never,
  } as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => (value: { readonly input: unknown }) => {
    state.answers.push(value.input);
    return Promise.resolve({ _tag: "Success", value: { sequence: 1, replayed: false } });
  }) as never,
}));
vi.mock(import("~/components/ui/toast"), async (original) => ({
  ...(await original()),
  toastManager: {
    add: (toast: { readonly title: string }) => {
      state.said.push(toast.title);
      return "toast";
    },
  } as never,
}));

const controls = {
  cancelState: "allowed" as const,
  cancelDisabled: false,
  resumeDisabled: false,
  cancel: () => {},
  resume: () => {},
};

const panel = (question: FactoryOpenQuestion = gate) => (
  <FactoryNeedsYou
    environmentId={environmentId}
    card={card}
    question={question}
    stages={[]}
    detail={null}
    offline={false}
    controls={controls}
    onOpenThread={() => {}}
  />
);

describe("FactoryNeedsYou", () => {
  it("asks for a comment before requesting changes or rejecting, and focuses the field", async () => {
    state.answers = [];
    state.said = [];
    await using screen = await render(panel());
    const comment = screen.getByLabelText(/Comment/);

    await screen.getByRole("button", { name: "Request changes" }).click();
    await expect
      .element(screen.getByText("Say what should change so the agent can revise it."))
      .toBeVisible();
    await expect.element(comment).toHaveFocus();
    await expect.element(comment).toHaveAttribute("aria-invalid", "true");

    await screen.getByRole("button", { name: "Reject" }).click();
    await expect
      .element(
        screen.getByText("Say why this should not go ahead. It stays in the task's history."),
      )
      .toBeVisible();
    await expect.element(comment).toHaveFocus();
    expect(state.answers).toEqual([]);

    await userEvent.type(comment, "Cache for 30 seconds, not 60.");
    await expect
      .element(screen.getByText(/Say why this should not go ahead/))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Request changes" }).click();
    await vi.waitFor(() =>
      expect(state.answers).toEqual([
        expect.objectContaining({
          taskId: "task-7",
          question: "spec-gate",
          decision: "request-changes",
          comment: "Cache for 30 seconds, not 60.",
        }),
      ]),
    );
    expect(state.said).toEqual(["Sent back to the agent with your comment."]);
  });

  it.each([
    [gate, "A gate this project or task added"],
    [
      {
        ...gate,
        name: "question:fixer:checks:1",
        kind: "question" as const,
        title: "Add the payment sandbox key?",
        choices: [{ value: "answer" as const, requireReason: true }],
        ownerReason: "sign-in" as const,
      },
      "A sign-in, secret or setting only you hold",
    ],
    [
      {
        ...gate,
        name: "question:build:1",
        kind: "question" as const,
        title: "Should refunds count?",
        choices: [{ value: "answer" as const, requireReason: true }],
        ownerReason: "visible-action" as const,
      },
      "An action other people will see",
    ],
    [
      {
        ...gate,
        name: "question:build:2",
        kind: "question" as const,
        title: "Which currency?",
        choices: [{ value: "answer" as const, requireReason: true }],
        ownerReason: "business-rule" as const,
      },
      "A business rule nobody wrote down",
    ],
  ])("says why the owner is needed: %#", async (question, why) => {
    await using screen = await render(panel(question));
    await expect.element(screen.getByTestId("factory-needs-you-why")).toHaveTextContent(why);
  });

  it("names no reason for a question that carries none", async () => {
    await using screen = await render(
      panel({
        ...gate,
        kind: "question",
        title: "New review comments, and no stage is set to answer them",
        choices: [{ value: "answer", requireReason: true }],
      }),
    );
    await expect.element(screen.getByText(/New review comments/)).toBeVisible();
    await expect.element(screen.getByTestId("factory-needs-you-why")).not.toBeInTheDocument();
  });

  it("approves without a comment", async () => {
    state.answers = [];
    state.said = [];
    await using screen = await render(panel());
    await screen.getByRole("button", { name: "Approve" }).click();
    await vi.waitFor(() =>
      expect(state.answers).toEqual([
        expect.objectContaining({ question: "spec-gate", decision: "approve" }),
      ]),
    );
    expect(state.answers[0]).not.toHaveProperty("comment");
  });
});
