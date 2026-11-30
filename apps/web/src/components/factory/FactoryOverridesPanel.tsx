import type {
  EnvironmentId,
  FactoryDefinitionReadResult,
  FactoryOverrides,
  ProjectId,
  RuntimeMode,
} from "@t3tools/contracts";
import { readFactoryAgent } from "@t3tools/shared/factoryAgentFile";
import { T, useGT, useMessages, Var } from "gt-react";
import { LockIcon } from "lucide-react";
import { useState } from "react";

import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";

import { factoryFailureMessage, newFactoryRequestId } from "./factoryBoard.logic";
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

      <section className="flex flex-col gap-2">
        <h2 className="font-semibold">
          <T>Model per agent</T>
        </h2>
        <div className="flex flex-col divide-y rounded-xl border">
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
              <div key={agent.name} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <span className="w-32 font-mono text-xs">{agent.name}</span>
                <span className="w-56 truncate text-muted-foreground text-xs">
                  {repository?.model
                    ? gt("Repository: {model}", { model: repository.model })
                    : gt("Repository: project default")}
                </span>
                <Input
                  size="sm"
                  aria-label={gt("Provider instance for {agent} on this instance", {
                    agent: agent.name,
                  })}
                  font="mono"
                  className="w-32"
                  placeholder="claudeAgent"
                  value={override.instanceId}
                  readOnly={readOnly}
                  onChange={(event) => set({ instanceId: event.target.value })}
                />
                <Input
                  size="sm"
                  aria-label={gt("Model for {agent} on this instance", { agent: agent.name })}
                  font="mono"
                  className="w-48 flex-1"
                  placeholder={gt("Same as the repository")}
                  value={override.model}
                  readOnly={readOnly}
                  onChange={(event) => set({ model: event.target.value })}
                />
              </div>
            );
          })}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="font-semibold">
          <T>Gates</T>
        </h2>
        {effective.gates.length === 0 ? (
          <p className="text-muted-foreground text-xs">
            <T>This workflow has no gates.</T>
          </p>
        ) : (
          <ul className="flex flex-col divide-y rounded-xl border">
            {effective.gates.map((gate) => (
              <li key={gate.stage} className="flex items-center gap-3 px-3 py-2">
                {gate.by === "repository" ? (
                  <>
                    <Switch checked disabled aria-label={gate.title} />
                    <span className="flex-1">{gate.title}</span>
                    <span className="inline-flex items-center gap-1 text-muted-foreground text-xs">
                      <LockIcon aria-hidden className="size-3" />
                      <T>On in the repository. It can't be switched off here.</T>
                    </span>
                  </>
                ) : (
                  <>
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
                    <span className="flex-1">{gate.title}</span>
                    <span className="text-muted-foreground text-xs">
                      <T>Off in the repository. Switch it on for tasks here.</T>
                    </span>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="override-cap">
            <T>Permission cap</T>
            <span className="font-normal text-muted-foreground">
              {" "}
              · {gt("only lower than {mode}", { mode: modeLabel(repositoryCap, resolve) })}
            </span>
          </Label>
          <Select
            value={maxMode}
            disabled={readOnly || (lowerModes.length === 0 && maxMode === "")}
            onValueChange={(value) => setMaxMode((value ?? "") as RuntimeMode | "")}
          >
            <SelectTrigger id="override-cap" size="sm">
              <SelectValue>
                {maxMode === "" ? gt("Same as the repository") : modeLabel(maxMode, resolve)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="">{gt("Same as the repository")}</SelectItem>
              {lowerModes.map((mode) => (
                <SelectItem key={mode.id} value={mode.id}>
                  {resolve(mode.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <div className="flex items-center gap-2 self-end pb-1.5">
          <Switch
            id="override-autostart"
            checked={noAutoStart}
            disabled={readOnly}
            onCheckedChange={setNoAutoStart}
          />
          <Label htmlFor="override-autostart">
            <T>Don't start Ready tasks on their own here</T>
          </Label>
        </div>
      </section>

      <div className="flex justify-end">
        <Button type="submit" size="sm" disabled={readOnly || busy}>
          <T>Save on this instance</T>
        </Button>
      </div>
    </form>
  );
}
