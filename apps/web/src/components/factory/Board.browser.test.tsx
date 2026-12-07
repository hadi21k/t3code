import { Atom } from "effect/reactivity";
import {
  EnvironmentId,
  type FactoryCard as FactoryCardData,
  type FactoryProjectState,
  FactoryTaskId,
  ProjectId,
} from "@t3tools/contracts";
import type { FactoryBoardState } from "@t3tools/client-runtime/state/factory";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { commands, page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { FactoryBoard } from "./FactoryBoardPage";

const environmentId = EnvironmentId.make("host");
const projectId = ProjectId.make("shop");

const project: FactoryProjectState = {
  projectId,
  title: "shop",
  taskPrefix: "SH",
  enabled: true,
  definition: { current: null, problems: [], checkedAt: null },
  runs: { autoStart: true, backlogToReady: false, running: 0 },
  permissionCap: "auto",
  permissionRequested: "auto",
  instance: { sealed: false, maxConcurrentRuns: 1, running: 0 },
  revision: 0,
};
const card = (number: number, column: FactoryCardData["column"]): FactoryCardData => ({
  taskId: FactoryTaskId.make(`task-${number}`),
  projectId,
  number,
  key: `SH-${number}`,
  title: `Task ${number}`,
  priority: "normal",
  labels: [],
  column,
  stageLabel: null,
  queuePosition: null,
  attention: null,
  failed: false,
  criteria: { passed: 0, total: 0 },
  pullRequest: null,
  waitingUntil: null,
  revision: 3,
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const state = vi.hoisted(() => ({
  board: null as FactoryBoardState | null,
  moves: [] as Array<unknown>,
  said: [] as Array<string>,
}));
const allowed = Atom.make(true);

vi.mock(import("~/state/factory"), () => ({
  factory: {
    board: (() => "board") as never,
    moveTask: { permissionAtom: () => allowed } as never,
    enableProject: { permissionAtom: () => allowed } as never,
    createTask: { permissionAtom: () => allowed } as never,
    createStarter: { permissionAtom: () => allowed } as never,
  } as never,
}));
vi.mock(import("./factoryFailure"), async (original) => ({
  ...(await original()),
  useFactoryQuery: (() => ({
    data: state.board,
    error: null,
    failure: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => (value: { readonly input: unknown }) => {
    state.moves.push(value.input);
    return Promise.resolve({
      _tag: "Success",
      value: { sequence: 1, written: true, problems: [] },
    });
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
// The board is under test, not the page frame around it.
vi.mock(import("./FactoryPage"), async (original) => ({
  ...(await original()),
  FactoryPage: (({ toolbar, children }: { toolbar?: ReactNode; children?: ReactNode }) => (
    <div>
      {toolbar}
      {children}
    </div>
  )) as never,
}));

function setup(
  cards: ReadonlyArray<FactoryCardData>,
  problems: FactoryProjectState["definition"]["problems"] = [],
) {
  state.board = {
    project: { ...project, definition: { ...project.definition, problems } },
    cards,
    objectives: [],
    lastSequence: 1,
    live: true,
  };
  state.moves = [];
  state.said = [];
}

/** A real pointer drag: press on the card, move in steps so dnd-kit picks it up, release on the column. */
async function drag(from: string, toColumn: string) {
  const card = browserPage.getByTestId(`factory-card-${from}`);
  const column = browserPage.getByTestId(`factory-column-${toColumn}`);
  await userEvent.hover(card);
  await commands.pointerDown();
  try {
    await userEvent.hover(card, { position: { x: 4, y: 4 } });
    await userEvent.hover(column, { force: true });
    await userEvent.hover(column, { position: { x: 40, y: 200 }, force: true });
  } finally {
    await commands.pointerUp();
  }
}

const board = () => (
  <FactoryBoard
    environmentId={environmentId}
    projectId={projectId}
    projectKey="shop"
    title="shop"
    offline={false}
    instanceLabel="host"
  />
);

describe("FactoryBoard", () => {
  it("keeps a long title to two lines beside two badges, with the count on the meta line", async () => {
    // A 1440-wide window less the app sidebar, as the board gets it in the app.
    await browserPage.viewport(1184, 900);
    const title = "Remove the old coupon banner";
    setup([
      {
        ...card(3, "done"),
        title,
        failed: true,
        stageLabel: "Rejected",
        criteria: { passed: 1, total: 1 },
      },
      { ...card(4, "done"), stageLabel: "Merged", criteria: { passed: 1, total: 1 } },
      {
        ...card(5, "needs-you"),
        title: "Show the cart total with tax",
        stageLabel: "Waiting for your approval",
        criteria: { passed: 1, total: 1 },
      },
    ]);
    await using screen = await render(board());
    const link = screen.getByRole("link", { name: title });
    await expect.element(link).toBeVisible();
    const element = link.element() as HTMLElement;
    const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
    expect(element.getBoundingClientRect().height).toBeLessThanOrEqual(lineHeight * 2 + 1);
    for (const key of ["SH-3", "SH-4", "SH-5"]) {
      const cardElement = screen.getByTestId(`factory-card-${key}`).element();
      const keyText = [...cardElement.querySelectorAll("span")].find(
        (node) => node.textContent === key,
      );
      const keyMiddle = (node: Element | null | undefined) => {
        const box = node?.getBoundingClientRect();
        return box === undefined ? -1 : box.top + box.height / 2;
      };
      // The count sits on the key's line on every card; state badges sit under the title, whole.
      const count = cardElement.querySelector('[aria-label$="acceptance criteria passed"]');
      expect(Math.abs(keyMiddle(count) - keyMiddle(keyText))).toBeLessThan(4);
      const titleBottom = cardElement.querySelector("a")?.getBoundingClientRect().bottom ?? 0;
      const badges = [...cardElement.querySelectorAll('[data-slot="badge"]')];
      expect(badges.length).toBeGreaterThan(0);
      for (const badge of badges)
        expect(badge.getBoundingClientRect().top).toBeGreaterThanOrEqual(titleBottom - 1);
    }
  });

  it("sends a Backlog card dropped on Ready as a move to Ready", async () => {
    await browserPage.viewport(2000, 900);
    setup([card(1, "backlog")]);
    await using screen = await render(board());
    await expect.element(screen.getByText("Task 1")).toBeVisible();
    await drag("SH-1", "ready");
    await vi.waitFor(() =>
      expect(state.moves).toEqual([
        expect.objectContaining({ taskId: "task-1", expectedRevision: 3, to: "ready" }),
      ]),
    );
  });

  it("offers a starter setup only when the project has no folder, and sends it", async () => {
    await browserPage.viewport(2000, 900);
    setup(
      [],
      [{ severity: "error", code: "invalid-yaml", message: "factory.yaml is not valid YAML." }],
    );
    {
      await using screen = await render(board());
      await expect
        .element(screen.getByText("The factory setup has a problem, so new tasks can't start."))
        .toBeVisible();
      await expect
        .element(screen.getByText("factory.yaml is not valid YAML."))
        .not.toBeInTheDocument();
      await expect
        .element(screen.getByRole("button", { name: "Create a starter setup" }))
        .not.toBeInTheDocument();
    }

    setup(
      [],
      [
        {
          severity: "error",
          code: "no-setup",
          message: "This project has no factory setup yet, so its tasks can't start.",
        },
      ],
    );
    await using screen = await render(board());
    await screen.getByRole("button", { name: "Create a starter setup" }).click();
    await vi.waitFor(() => expect(state.said).toEqual(["Starter setup saved"]));
    expect(state.moves).toEqual([expect.objectContaining({ projectId: "shop" })]);
  });

  it("creates a task in a dialog, refusing an empty title and sending on Mod+Enter", async () => {
    await browserPage.viewport(2000, 900);
    setup([]);
    await using screen = await render(board());
    await screen.getByRole("button", { name: "New task" }).click();
    // The dialog is portalled to the page, outside the rendered board.
    const dialog = browserPage.getByRole("dialog", { name: "New task" });
    await expect.element(dialog).toBeVisible();

    await dialog.getByRole("button", { name: "Create task" }).click();
    await expect
      .element(dialog.getByText("Give the task a title so you can find it on the board."))
      .toBeVisible();
    expect(state.moves).toEqual([]);
    await userEvent.fill(dialog.getByRole("textbox", { name: "Title" }), "Export orders as CSV");
    const criteria = dialog.getByRole("textbox", { name: /^Acceptance criteria/ });
    await userEvent.fill(criteria, "The orders table has an Export button");
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await vi.waitFor(() =>
      expect(state.moves).toEqual([
        expect.objectContaining({
          projectId: "shop",
          title: "Export orders as CSV",
          acceptanceCriteria: ["The orders table has an Export button"],
          priority: "normal",
        }),
      ]),
    );
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("takes files into a new task, removes one, and refuses one over chat's size limit inline", async () => {
    await browserPage.viewport(2000, 900);
    setup([]);
    await using screen = await render(board());
    await screen.getByRole("button", { name: "New task" }).click();
    const dialog = browserPage.getByRole("dialog", { name: "New task" });
    const input = document.getElementById("factory-task-files") as HTMLInputElement;
    const pick = (files: ReadonlyArray<File>) => {
      const transfer = new DataTransfer();
      for (const file of files) transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    };
    pick([
      new File(["%PDF-1.4"], "spec.pdf", { type: "application/pdf" }),
      new File(["a,b"], "orders.csv", { type: "text/csv" }),
    ]);
    await expect.element(dialog.getByText("spec.pdf")).toBeVisible();
    await expect.element(dialog.getByText("orders.csv")).toBeVisible();
    await dialog.getByRole("button", { name: "Remove orders.csv" }).click();
    await expect.element(dialog.getByText("orders.csv")).not.toBeInTheDocument();

    pick([
      new File([new Uint8Array(51 * 1024 * 1024)], "recording.mov", { type: "video/quicktime" }),
    ]);
    await expect
      .element(dialog.getByText("'recording.mov' exceeds the 50 MB attachment limit."))
      .toBeVisible();
    await expect.element(dialog.getByText("spec.pdf")).toBeVisible();
  });

  it("shows a task held by a usage limit as paused until its reset", async () => {
    await browserPage.viewport(2000, 900);
    setup([
      { ...card(3, "working"), stageLabel: "Build", waitingUntil: "2099-01-01T14:00:00.000Z" },
    ]);
    await using screen = await render(board());
    const working = screen.getByTestId("factory-column-working");
    await expect.element(working.getByText(/^Paused until /)).toBeVisible();
  });

  it("refuses a running card's drop with the reason and sends nothing", async () => {
    await browserPage.viewport(2000, 900);
    setup([card(2, "working")]);
    await using screen = await render(board());
    await expect.element(screen.getByText("Task 2")).toBeVisible();
    await drag("SH-2", "done");
    await vi.waitFor(() =>
      expect(state.said).toEqual([
        "SH-2 moves on its own while the factory works. To stop it, open the task and cancel the run.",
      ]),
    );
    expect(state.moves).toEqual([]);
    const working = screen.getByTestId("factory-column-working");
    await expect.element(working.getByText("Task 2")).toBeVisible();
  });
});
