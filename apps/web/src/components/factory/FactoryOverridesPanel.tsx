import type {
  EnvironmentId,
  FactoryDefinitionReadResult,
  FactoryOverrides,
  ProjectId,
  RuntimeMode,
} from "@t3tools/contracts";
import { readFactoryAgent } from "@t3tools/shared/factoryAgentFile";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";

import { newFactoryRequestId } from "./factoryBoard.logic";
import { FactoryModelPicker, FactoryModelReset, useFactoryModelName } from "./FactoryModelPicker";
import { FACTORY_RUNTIME_MODES, factoryAgentsOf, modeLabel } from "./factorySetup.logic";
import { factoryFailureToast } from "./factoryToast";

/** The two fields the row edits, over whatever else a stored override holds (its options). */
type ModelDraft = {
  readonly instanceId: string;
  readonly model: string;
  readonly rest: Readonly<Record<string, unknown>>;
  /** The instance the stored options were for; options never carry over to another one. */
  readonly restInstance: string;
};

interface OverridesDraft {
  readonly models: ReadonlyMap<string, ModelDraft>;
  readonly gates: ReadonlySet<string>;
  readonly maxMode: RuntimeMode | "";
  readonly noAutoStart: boolean;
}

const modelOf = (value: unknown): ModelDraft | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { instanceId, model, ...rest } = value as Record<string, unknown>;
  const instance = String(instanceId ?? "");
  return { instanceId: instance, model: String(model ?? ""), rest, restInstance: instance };
};

const NO_MODEL: ModelDraft = { instanceId: "", model: "", rest: {}, restInstance: "" };

/**
 * Personal overrides: kept in this instance's project settings, never in the project's setup or
 * its exports. They change models and only make the factory stricter. Each change applies when
 * made, as Settings does.
 */
export function FactoryOverridesPanel({
  environmentId,
  projectId,
  data,
  readOnly,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly data: FactoryDefinitionReadResult;
  readonly readOnly: boolean;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const updateProject = useAtomCommand(factory.updateProject, {
    label: "factory save overrides",
    reportFailure: false,
  });
  const [draft, setDraft] = useState<OverridesDraft>(() => ({
    models: new Map(
      Object.entries(data.overrides.models ?? {}).flatMap(([agent, value]) => {
        const model = modelOf(value);
        return model === null ? [] : [[agent, model] as const];
      }),
    ),
    gates: new Set(data.overrides.gates?.enable ?? []),
    maxMode: data.overrides.maxRuntimeMode ?? "",
    noAutoStart: data.overrides.runs?.autoStart === false,
  }));
  const [busy, setBusy] = useState(false);
  const modelName = useFactoryModelName(environmentId, projectId);
  const effective = data.effective;

  if (effective === null) return null;

  // Rows and names come from the version new tasks start with, as the server checks them.
  const agents = effective.agents;
  const filesByAgent = new Map(factoryAgentsOf(data.files).map((agent) => [agent.name, agent]));
  // Options come from the setup's own cap, so a saved override can always be changed back.
  const repositoryCap = effective.repositoryMaxRuntimeMode;
  const lowerModes = FACTORY_RUNTIME_MODES.slice(
    0,
    FACTORY_RUNTIME_MODES.findIndex((mode) => mode.id === repositoryCap),
  );
  const agentNames = new Set([
    ...agents.map((agent) => agent.name),
    ...(effective.ignored.includes("models.coordinator") ? [] : ["coordinator"]),
  ]);
  const gateNames = new Set(effective.gates.map((gate) => gate.stage));
  const locked = readOnly || busy;

  const apply = async (next: OverridesDraft) => {
    const previous = draft;
    setDraft(next);
    // Overrides naming what the setup no longer has do nothing, so a change drops them.
    const keptModels = [...next.models.entries()]
      .filter(
        ([agent, model]) =>
          agentNames.has(agent) && (model.instanceId !== "" || model.model !== ""),
      )
      .map(([agent, model]) => [
        agent,
        {
          ...(model.instanceId === model.restInstance ? model.rest : {}),
          instanceId: model.instanceId,
          model: model.model,
        },
      ]);
    const keptGates = [...next.gates].filter((stage) => gateNames.has(stage));
    const keptMode = lowerModes.some((mode) => mode.id === next.maxMode) ? next.maxMode : "";
    const overrides: FactoryOverrides = {
      ...(keptModels.length === 0 ? {} : { models: Object.fromEntries(keptModels) }),
      ...(keptGates.length === 0 ? {} : { gates: { enable: keptGates } }),
      ...(keptMode === "" ? {} : { maxRuntimeMode: keptMode }),
      ...(next.noAutoStart ? { runs: { autoStart: false } } : {}),
    };
    setBusy(true);
    const result = await updateProject({
      environmentId,
      input: {
        requestId: newFactoryRequestId(),
        projectId,
        expectedRevision: data.revision,
        patch: { overrides },
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setDraft(previous);
      factoryFailureToast(gt("Could not change this setting"), result);
      return;
    }
    onSaved();
  };

  return (
    <>
      <SettingsSection title={gt("Model per agent on this instance")}>
        {agents.map((agent) => {
          const file = filesByAgent.get(agent.name);
          const repository = file === undefined ? null : readFactoryAgent(file.content).model;
          const override = draft.models.get(agent.name) ?? NO_MODEL;
          return (
            <SettingsRow
              key={agent.name}
              title={agent.name}
              description={
                repository?.model
                  ? gt("The setup uses {model}.", { model: modelName(repository) })
                  : gt("The setup uses the project's default model.")
              }
              resetAction={
                <FactoryModelReset
                  value={override}
                  emptyLabel={gt("Same as the setup")}
                  resetLabel={gt("Use the setup's model for {agent}", {
                    agent: agent.name,
                  })}
                  readOnly={locked}
                  onReset={() =>
                    void apply({
                      ...draft,
                      models: new Map(draft.models).set(agent.name, {
                        ...override,
                        instanceId: "",
                        model: "",
                      }),
                    })
                  }
                />
              }
              control={
                <FactoryModelPicker
                  environmentId={environmentId}
                  projectId={projectId}
                  value={override}
                  emptyLabel={gt("Same as the setup")}
                  resetLabel={gt("Use the setup's model for {agent}", {
                    agent: agent.name,
                  })}
                  ariaLabel={gt("Model for {agent} on this instance", { agent: agent.name })}
                  readOnly={locked}
                  inRow
                  onChange={(model) =>
                    void apply({
                      ...draft,
                      models: new Map(draft.models).set(agent.name, {
                        ...override,
                        ...(model ?? { instanceId: "", model: "" }),
                      }),
                    })
                  }
                />
              }
            />
          );
        })}
      </SettingsSection>

      <SettingsSection title={gt("Gates on this instance")}>
        {effective.gates.length === 0 ? (
          <SettingsRow
            title={gt("No gates")}
            description={gt("This workflow never stops for your approval.")}
          />
        ) : (
          effective.gates.map((gate) =>
            gate.by === "repository" ? (
              <SettingsRow
                key={gate.stage}
                title={gate.title}
                description={gt("On in the setup. It can't be switched off here.")}
                control={<Switch checked disabled aria-label={gate.title} />}
              />
            ) : (
              <SettingsRow
                key={gate.stage}
                title={gate.title}
                description={gt("Off in the setup. Switch it on for tasks here.")}
                control={
                  <Switch
                    checked={draft.gates.has(gate.stage)}
                    disabled={locked}
                    aria-label={gate.title}
                    onCheckedChange={(on) => {
                      const gates = new Set(draft.gates);
                      if (on) gates.add(gate.stage);
                      else gates.delete(gate.stage);
                      void apply({ ...draft, gates });
                    }}
                  />
                }
              />
            ),
          )
        )}
      </SettingsSection>

      <SettingsSection title={gt("Runs on this instance")}>
        <SettingsRow
          title={gt("Permission cap")}
          description={gt("Lower than {mode}, for tasks started here.", {
            mode: modeLabel(repositoryCap, resolve),
          })}
          control={
            <Select
              value={draft.maxMode}
              disabled={locked || (lowerModes.length === 0 && draft.maxMode === "")}
              onValueChange={(value) =>
                void apply({ ...draft, maxMode: (value ?? "") as RuntimeMode | "" })
              }
            >
              <SelectTrigger size="sm" aria-label={gt("Permission cap")}>
                <SelectValue>
                  {draft.maxMode === ""
                    ? gt("Same as the setup")
                    : modeLabel(draft.maxMode, resolve)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="">{gt("Same as the setup")}</SelectItem>
                {lowerModes.map((mode) => (
                  <SelectItem key={mode.id} value={mode.id}>
                    {resolve(mode.label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
        <SettingsRow
          title={gt("Don't start Ready tasks on their own here")}
          description={gt("Tasks wait in Ready until you start them.")}
          control={
            <Switch
              checked={draft.noAutoStart}
              disabled={locked}
              aria-label={gt("Don't start Ready tasks on their own here")}
              onCheckedChange={(noAutoStart) => void apply({ ...draft, noAutoStart })}
            />
          }
        />
        {effective.ignored.length === 0 ? null : (
          <SettingsRow
            title={gt("Settings that do nothing")}
            description={
              <T>
                Some of these name an agent or a gate the setup no longer has. The next change here
                drops them.
              </T>
            }
          />
        )}
      </SettingsSection>
    </>
  );
}
