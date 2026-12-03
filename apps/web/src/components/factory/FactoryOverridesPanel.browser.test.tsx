import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  type FactoryDefinitionReadResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { FactoryOverridesPanel } from "./FactoryOverridesPanel";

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
const update = vi.fn(async (_request: unknown) => ({ _tag: "Success" as const, value: {} }));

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
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => update) as never,
}));

const agentFile = (name: string) => ({
  path: `agents/${name}.md`,
  content: `---\ndescription: The ${name}.\n---\n\nWork.\n`,
});

const data = (
  overrides: FactoryDefinitionReadResult["overrides"],
): FactoryDefinitionReadResult => ({
  files: [agentFile("builder"), agentFile("reviewer")],
  setupHash: "hash",
  current: null,
  problems: [],
  overrides,
  revision: 3,
  effective: {
    overridesHash: "overrides",
    agents: [
      { name: "builder", model: null, modelOverridden: false },
      { name: "reviewer", model: null, modelOverridden: false },
    ],
    gates: [],
    maxRuntimeMode: "auto-accept-edits",
    repositoryMaxRuntimeMode: "auto-accept-edits",
    ignored: [],
  },
});

const renderPanel = (overrides: FactoryDefinitionReadResult["overrides"]) =>
  render(
    <FactoryOverridesPanel
      environmentId={EnvironmentId.make("host")}
      projectId={ProjectId.make("project")}
      data={data(overrides)}
      readOnly={false}
      onSaved={() => {}}
    />,
  );

const savedOverrides = () => {
  const request = update.mock.calls.at(-1)?.[0] as
    | { input: { patch: { overrides: unknown } } }
    | undefined;
  return request?.input.patch.overrides;
};

describe("FactoryOverridesPanel", () => {
  it("picks an agent's model here with the app's model picker", async () => {
    update.mockClear();
    await using screen = await renderPanel({});

    await expect
      .element(screen.getByRole("textbox", { name: "Model for builder on this instance" }))
      .not.toBeInTheDocument();
    const picker = screen.getByRole("button", { name: "Model for builder on this instance" });
    await expect.element(picker).toHaveTextContent("Same as the setup");
    await picker.click();
    await browserPage.getByRole("option", { name: /Claude Sonnet 4\.6/ }).click();

    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(savedOverrides()).toEqual({
      models: { builder: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" } },
    });
  });

  it("goes back to the setup's model by dropping the override", async () => {
    update.mockClear();
    await using screen = await renderPanel({
      models: { builder: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" } },
    });

    await screen.getByRole("button", { name: "Use the setup's model for builder" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Model for builder on this instance" }))
      .toHaveTextContent("Same as the setup");

    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(savedOverrides()).toEqual({});
  });

  it("keeps an override this instance does not list, shown as written", async () => {
    update.mockClear();
    const stored = {
      instanceId: "elsewhereAgent",
      model: "mystery-model-9",
      options: [{ id: "effort", value: "high" }],
    };
    await using screen = await renderPanel({ models: { reviewer: stored } });

    await expect.element(screen.getByText("elsewhereAgent · mystery-model-9")).toBeVisible();
    await expect.element(screen.getByText("Not available here")).toBeVisible();
    await screen.getByRole("switch", { name: "Don't start Ready tasks on their own here" }).click();

    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(savedOverrides()).toEqual({ models: { reviewer: stored }, runs: { autoStart: false } });
  });

  it("applies a change when it is made, with no Save button", async () => {
    update.mockClear();
    await using screen = await renderPanel({});

    await expect
      .element(screen.getByRole("button", { name: "Save on this instance" }))
      .not.toBeInTheDocument();
    await screen.getByRole("switch", { name: "Don't start Ready tasks on their own here" }).click();

    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(savedOverrides()).toEqual({ runs: { autoStart: false } });
  });
});
