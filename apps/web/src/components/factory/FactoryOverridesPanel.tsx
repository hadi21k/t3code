import type {
  EnvironmentId,
  FactoryDefinitionReadResult,
  FactoryOverrides,
  ProjectId,
  RuntimeMode,
} from "@t3tools/contracts";
import { readFactoryAgent } from "@t3tools/shared/factoryAgentFile";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";

import { factoryFailureMessage, newFactoryRequestId } from "./factoryBoard.logic";
import { FactoryModelPicker } from "./FactoryModelPicker";
import { FACTORY_RUNTIME_MODES, factoryAgentsOf, modeLabel } from "./factorySetup.logic";

/** The two fields the form edits, over whatever else a stored override holds (its options). */
type ModelDraft = {
  readonly instanceId: string;
  readonly model: string;
  readonly rest: Readonly<Record<string, unknown>>;
  /** The instance the stored options were for; options never carry over to another one. */
  readonly restInstance: string;
};

const modelOf = (value: unknown): ModelDraft | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { instanceId, model, ...rest } = value as Record<string, unknown>;
  const instance = String(instanceId ?? "");
  return { instanceId: instance, model: String(model ?? ""), rest, restInstance: instance };
};

/**
 * Personal overrides: kept in this instance's project settings and never written to the
 * repository. They change models and only make the factory stricter.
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
  const [models, setModels] = useState<ReadonlyMap<string, ModelDraft>>(
    () =>
      new Map(
        Object.entries(data.overrides.models ?? {}).flatMap(([agent, value]) => {
          const model = modelOf(value);
          return model === null ? [] : [[agent, model] as const];
        }),
      ),
  );
  const [gates, setGates] = useState<ReadonlySet<string>>(
    () => new Set(data.overrides.gates?.enable ?? []),
  );
  const [maxMode, setMaxMode] = useState<RuntimeMode | "">(data.overrides.maxRuntimeMode ?? "");
  const [noAutoStart, setNoAutoStart] = useState(data.overrides.runs?.autoStart === false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const effective = data.effective;

  if (effective === null)
    return (
      <p className="text-muted-foreground text-sm">
        <T>
          Overrides apply over a working setup. Fix the problems in <Var>{`${data.folder}/`}</Var>{" "}
          first.
        </T>
      </p>
    );

  // Rows and names come from the version new tasks start with, as the server checks them; the
  // files on disk may be invalid meanwhile.
  const agents = effective.agents;
  const filesByAgent = new Map(factoryAgentsOf(data.files).map((agent) => [agent.name, agent]));
  // Options come from the repository's own cap, so a saved override can always be changed back.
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

  const submit = async () => {
    // Overrides naming what the setup no longer has do nothing, so a save drops them.
    const keptModels = [...models.entries()]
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
    const keptGates = [...gates].filter((stage) => gateNames.has(stage));
    const keptMode = lowerModes.some((mode) => mode.id === maxMode) ? maxMode : "";
    const overrides: FactoryOverrides = {
      ...(keptModels.length === 0 ? {} : { models: Object.fromEntries(keptModels) }),
      ...(keptGates.length === 0 ? {} : { gates: { enable: keptGates } }),
      ...(keptMode === "" ? {} : { maxRuntimeMode: keptMode }),
      ...(noAutoStart ? { runs: { autoStart: false } } : {}),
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
      setRefusal(factoryFailureMessage(result));
      return;
    }
    setRefusal(null);
    toastManager.add({
      type: "success",
      title: gt("Saved on this instance only. New tasks here start with it."),
    });
    onSaved();
  };

  return (
    <form
      aria-label={gt("Only on this instance")}
      className="flex max-w-4xl flex-col gap-5 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <p className="text-muted-foreground">
        <T>
          These settings stay on this instance and are never written to the repository, so
          colleagues never get them. They may change models and make the factory stricter, never
          looser. New tasks start with them; running tasks keep what they started with.
        </T>
      </p>
      {refusal === null ? null : (
        <Alert variant="error">
          <AlertDescription>{refusal}</AlertDescription>
        </Alert>
      )}
      {effective.ignored.length === 0 ? null : (
        <Alert variant="warning">
          <AlertDescription>
            {gt(
              "These overrides name something the setup no longer has, so they do nothing: {names}",
              {
                names: effective.ignored.join(", "),
              },
            )}
          </AlertDescription>
        </Alert>
      )}

      <SettingsSection title={gt("Model per agent")}>
        {agents.map((agent) => {
          const file = filesByAgent.get(agent.name);
          const repository = file === undefined ? null : readFactoryAgent(file.content).model;
          const override = models.get(agent.name) ?? {
            instanceId: "",
            model: "",
            rest: {},
            restInstance: "",
          };
          const set = (patch: Partial<ModelDraft>) =>
            setModels(new Map(models).set(agent.name, { ...override, ...patch }));
          return (
            <SettingsRow
              key={agent.name}
              title={<span className="font-mono">{agent.name}</span>}
              description={
                repository?.model
                  ? gt("Repository: {model}", { model: repository.model })
                  : gt("Repository: project default")
              }
              control={
                <FactoryModelPicker
                  environmentId={environmentId}
                  projectId={projectId}
                  value={override}
                  emptyLabel={gt("Same as the repository")}
                  resetLabel={gt("Use the repository's model for {agent}", {
                    agent: agent.name,
                  })}
                  ariaLabel={gt("Model for {agent} on this instance", { agent: agent.name })}
                  readOnly={readOnly}
                  onChange={(model) => set(model ?? { instanceId: "", model: "" })}
                />
              }
            />
          );
        })}
      </SettingsSection>

      <SettingsSection title={gt("Gates")}>
        {effective.gates.length === 0 ? (
          <SettingsRow title={gt("This workflow has no gates.")} />
        ) : (
          effective.gates.map((gate) =>
            gate.by === "repository" ? (
              <SettingsRow
                key={gate.stage}
                title={gate.title}
                description={gt("On in the repository. It can't be switched off here.")}
                managed={gt("On in the repository. It can't be switched off here.")}
                control={<Switch checked disabled aria-label={gate.title} />}
              />
            ) : (
              <SettingsRow
                key={gate.stage}
                title={gate.title}
                description={gt("Off in the repository. Switch it on for tasks here.")}
                control={
                  <Switch
                    checked={gates.has(gate.stage)}
                    disabled={readOnly}
                    aria-label={gate.title}
                    onCheckedChange={(on) => {
                      const next = new Set(gates);
                      if (on) next.add(gate.stage);
                      else next.delete(gate.stage);
                      setGates(next);
                    }}
                  />
                }
              />
            ),
          )
        )}
      </SettingsSection>

      <SettingsSection title={gt("Runs")}>
        <SettingsRow
          title={gt("Permission cap")}
          description={gt("only lower than {mode}", { mode: modeLabel(repositoryCap, resolve) })}
          control={
            <Select
              value={maxMode}
              disabled={readOnly || (lowerModes.length === 0 && maxMode === "")}
              onValueChange={(value) => setMaxMode((value ?? "") as RuntimeMode | "")}
            >
              <SelectTrigger size="sm" aria-label={gt("Permission cap")}>
                <SelectValue>
                  {maxMode === "" ? gt("Same as the repository") : modeLabel(maxMode, resolve)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="">{gt("Same as the repository")}</SelectItem>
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
          control={
            <Switch
              checked={noAutoStart}
              disabled={readOnly}
              aria-label={gt("Don't start Ready tasks on their own here")}
              onCheckedChange={setNoAutoStart}
            />
          }
        />
      </SettingsSection>

      <div className="flex justify-end">
        <Button type="submit" size="sm" disabled={readOnly || busy}>
          {busy ? <Spinner size="sm" /> : null}
          <T>Save on this instance</T>
        </Button>
      </div>
    </form>
  );
}
