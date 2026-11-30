import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { FactoryAgentsPanel } from "./FactoryAgentsPanel";
import type { FactorySave } from "./FactoryProblemList";

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() => new Map()) as never,
}));

const FILES = [
  {
    path: "factory.yaml",
    content: "format: 1\nworkflow: default\ncoordinator:\n  agent: builder\n",
  },
  {
    path: "workflows/default.yaml",
    content:
      "start: build\nstages:\n  build:\n    kind: agent\n    title: Build\n    agent: builder\n    next: [pr]\n  pr:\n    kind: pr\n    next: []\n",
  },
  { path: "agents/builder.md", content: "---\ndescription: Builds the task.\n---\n\nBuild it.\n" },
];

describe("FactoryAgentsPanel", () => {
  it("shows a refused save's problem next to its field and keeps the edit on screen", async () => {
    const save = vi.fn<FactorySave>(async () => ({
      kind: "invalid",
      problems: [
        {
          severity: "error",
          code: "invalid-value",
          message:
            'In agents/builder.md, description is ""; it should be text of 1 to 200 characters.',
          file: "agents/builder.md",
          path: "description",
        },
      ],
    }));
    await using screen = await render(
      <FactoryAgentsPanel
        environmentId={EnvironmentId.make("host")}
        folder=".factory"
        files={FILES}
        readOnly={false}
        save={save}
        chosen={null}
        onChoose={() => {}}
        refreshing={false}
      />,
    );

    const role = screen.getByRole("textbox", { name: "Role · One line" });
    await userEvent.clear(role);
    await screen.getByRole("button", { name: "Save" }).click();

    await expect
      .element(browserPage.getByText("it should be text of 1 to 200 characters", { exact: false }))
      .toBeVisible();
    await expect.element(role).toHaveAttribute("aria-invalid", "true");
    await expect.element(role).toHaveValue("");
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]?.[0]).toEqual([
      { path: "agents/builder.md", content: '---\ndescription: ""\n---\n\nBuild it.\n' },
    ]);
  });

  it("refuses to remove an agent a stage still names, without saving", async () => {
    const save = vi.fn<FactorySave>(async () => ({ kind: "written" }));
    await using screen = await render(
      <FactoryAgentsPanel
        environmentId={EnvironmentId.make("host")}
        folder=".factory"
        files={FILES}
        readOnly={false}
        save={save}
        chosen={null}
        onChoose={() => {}}
        refreshing={false}
      />,
    );
    await expect.element(screen.getByText("Coordinator · Runs Build")).toBeVisible();
    await screen.getByRole("button", { name: "Remove agent" }).click();
    expect(save).not.toHaveBeenCalled();
  });
});
