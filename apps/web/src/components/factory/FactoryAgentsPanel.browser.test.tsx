import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { FactoryAgentsPanel } from "./FactoryAgentsPanel";
import type { FactorySave } from "./FactoryProblemList";

const providers = Atom.make<ReadonlyArray<ServerProvider>>([
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-03T00:00:00.000Z",
    models: [
      {
        slug: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      },
    ],
    slashCommands: [],
    skills: [],
  },
]);

const noConfig = Atom.make(null);

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() => new Map()) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: (() => providers) as never,
      // Opening the picker asks the environment for new models; there is none here.
      configValueAtom: (() => noConfig) as never,
    },
  };
});
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => DEFAULT_UNIFIED_SETTINGS) as never,
}));

const withBuilder = (frontMatter: string) => [
  ...FILES.filter((file) => file.path !== "agents/builder.md"),
  {
    path: "agents/builder.md",
    content: `---\ndescription: Builds the task.\n${frontMatter}---\n\nBuild it.\n`,
  },
];

const renderPanel = (files: ReadonlyArray<{ path: string; content: string }>, save: FactorySave) =>
  render(
    <FactoryAgentsPanel
      environmentId={EnvironmentId.make("host")}
      projectId={ProjectId.make("project")}
      folder=".factory"
      files={files}
      readOnly={false}
      save={save}
      chosen={null}
      onChoose={() => {}}
      refreshing={false}
    />,
  );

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
    await using screen = await renderPanel(FILES, save);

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
    await using screen = await renderPanel(FILES, save);
    await expect.element(screen.getByText("Coordinator · Runs Build")).toBeVisible();
    await screen.getByRole("button", { name: "Remove agent" }).click();
    expect(save).not.toHaveBeenCalled();
  });

  it("picks the model with the app's model picker and writes it as the file's model", async () => {
    const save = vi.fn<FactorySave>(async () => ({ kind: "written" }));
    await using screen = await renderPanel(FILES, save);

    await expect
      .element(screen.getByRole("textbox", { name: "Provider instance" }))
      .not.toBeInTheDocument();
    const picker = screen.getByRole("button", { name: "Model", exact: true });
    await expect.element(picker).toHaveTextContent("The project's default");
    await picker.click();
    await browserPage.getByRole("option", { name: /Claude Sonnet 4\.6/ }).click();
    await screen.getByRole("button", { name: "Save" }).click();

    expect(save.mock.calls[0]?.[0]).toEqual([
      {
        path: "agents/builder.md",
        content:
          "---\ndescription: Builds the task.\nmodel:\n  instanceId: claudeAgent\n  model: claude-sonnet-4-6\n---\n\nBuild it.\n",
      },
    ]);
  });

  it("goes back to the project default by leaving the model out", async () => {
    const save = vi.fn<FactorySave>(async () => ({ kind: "written" }));
    await using screen = await renderPanel(
      withBuilder("model:\n  instanceId: claudeAgent\n  model: claude-sonnet-4-6\n"),
      save,
    );

    await screen.getByRole("button", { name: "Use the project default" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Model", exact: true }))
      .toHaveTextContent("The project's default");
    await screen.getByRole("button", { name: "Save" }).click();

    expect(save.mock.calls[0]?.[0]).toEqual([
      {
        path: "agents/builder.md",
        content: "---\ndescription: Builds the task.\n---\n\nBuild it.\n",
      },
    ]);
  });

  it("keeps a model this instance does not list, shown as written", async () => {
    const save = vi.fn<FactorySave>(async () => ({ kind: "written" }));
    const front = "model:\n  instanceId: elsewhereAgent\n  model: mystery-model-9\n";
    await using screen = await renderPanel(withBuilder(front), save);

    await expect.element(screen.getByText("elsewhereAgent · mystery-model-9")).toBeVisible();
    await expect.element(screen.getByText("Not available here")).toBeVisible();
    await screen.getByRole("button", { name: "Save" }).click();

    expect(save.mock.calls[0]?.[0]).toEqual([
      {
        path: "agents/builder.md",
        content: `---\ndescription: Builds the task.\n${front}---\n\nBuild it.\n`,
      },
    ]);
  });
});
