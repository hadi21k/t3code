import type {
  EnvironmentId,
  FactoryDefinitionFile,
  FactoryDefinitionProblem,
  ProjectId,
} from "@t3tools/contracts";
import {
  EMPTY_FACTORY_AGENT,
  FACTORY_AGENT_NAME,
  type FactoryAgentDraft,
  type FactoryAgentUse,
  factoryAgentPath,
  factoryAgentUses,
  factorySkillNames,
  readFactoryAgent,
  writeFactoryAgent,
} from "@t3tools/shared/factoryAgentFile";
import { T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon, TriangleAlertIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { requestConfirmDialog } from "~/confirmDialog";
import { cn } from "~/lib/utils";
import { useServerConfigs } from "~/state/entities";

import {
  FACTORY_BUILT_IN_TOOLS,
  FACTORY_RUNTIME_MODES,
  type FactoryAgentSummary,
  factoryAgentsOf,
  modeLabel,
  splitFactoryAgentProblems,
} from "./factorySetup.logic";
import { FactoryModelPicker } from "./FactoryModelPicker";
import { type FactorySave, FactoryProblemList } from "./FactoryProblemList";
import { useUnsavedChangesGuard } from "./useUnsavedChangesGuard";

const NEW_AGENT = "\0new";

export function FactoryAgentsPanel({
  environmentId,
  projectId,
  folder,
  files,
  readOnly,
  save,
  chosen,
  onChoose,
  refreshing,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly folder: string;
  readonly files: ReadonlyArray<FactoryDefinitionFile>;
  readonly readOnly: boolean;
  readonly save: FactorySave;
  /** Held by the page, so a save that reloads the files keeps the same agent open. */
  readonly chosen: string | null;
  readonly onChoose: (name: string | null) => void;
  /** A save was written and its files are not here yet; the editor waits for them. */
  readonly refreshing: boolean;
}) {
  const gt = useGT();
  const agents = factoryAgentsOf(files);
  const uses = factoryAgentUses(files);
  const selected =
    chosen === NEW_AGENT || agents.some((entry) => entry.name === chosen)
      ? (chosen ?? NEW_AGENT)
      : (agents[0]?.name ?? NEW_AGENT);
  const setSelected = onChoose;
  const agent = agents.find((entry) => entry.name === selected) ?? null;
  const instanceServers = Object.keys(
    useServerConfigs().get(environmentId)?.settings.mcpServers ?? {},
  );

  return (
    <div className="grid gap-4 md:grid-cols-[17rem_minmax(0,1fr)]">
      <section aria-label={gt("Agents")} className="flex flex-col gap-2">
        <ul className="divide-y rounded-lg border">
          {agents.map((entry) => (
            <li key={entry.name}>
              <button
                type="button"
                aria-current={entry.name === selected ? "true" : undefined}
                onClick={() => setSelected(entry.name)}
                className={cn(
                  "flex w-full flex-col items-start gap-0.5 px-3 py-2.5 text-start text-sm hover:bg-accent/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  entry.name === selected && "bg-accent",
                )}
              >
                <span className="flex w-full items-center gap-2">
                  <span className="font-mono text-sm">{entry.name}</span>
                  {entry.model === null ? null : (
                    <span className="ms-auto truncate text-muted-foreground text-xs">
                      {entry.model}
                    </span>
                  )}
                </span>
                <span className="line-clamp-2 text-muted-foreground text-xs">
                  {entry.description}
                </span>
                <UseLine uses={uses.get(entry.name) ?? []} />
              </button>
            </li>
          ))}
        </ul>
        <Button
          variant="outline"
          size="sm"
          disabled={readOnly}
          onClick={() => setSelected(NEW_AGENT)}
          className="self-start"
        >
          <PlusIcon />
          <T>Add agent</T>
        </Button>
      </section>
      {refreshing ? (
        <div role="status" className="flex items-center gap-2 p-4 text-muted-foreground text-sm">
          <Spinner size="sm" />
          <T>Loading the saved files…</T>
        </div>
      ) : (
        <AgentEditor
          key={selected}
          agent={selected === NEW_AGENT ? null : agent}
          agents={agents}
          uses={selected === NEW_AGENT ? [] : (uses.get(selected) ?? [])}
          skills={factorySkillNames(files)}
          instanceServers={instanceServers}
          environmentId={environmentId}
          projectId={projectId}
          folder={folder}
          readOnly={readOnly}
          save={save}
          onSaved={setSelected}
        />
      )}
    </div>
  );
}

/** Each use as a label of its own ("Runs Build", "Coordinator"), shown as a list. */
const labelsOfUses = (uses: ReadonlyArray<FactoryAgentUse>, gt: ReturnType<typeof useGT>) =>
  uses.map((use) =>
    use.kind === "stage"
      ? gt("Runs {stage}", { stage: use.by })
      : use.kind === "coordinator"
        ? gt("Coordinator")
        : use.kind === "fixer"
          ? gt("Fixes what keeps failing")
          : gt("Helper of {agent}", { agent: use.by }),
  );

function UseLine({ uses }: { readonly uses: ReadonlyArray<FactoryAgentUse> }) {
  const gt = useGT();
  if (uses.length === 0)
    return (
      <span className="text-muted-foreground/70 text-xs">
        <T>Not used by any stage</T>
      </span>
    );
  return (
    <span className="text-muted-foreground text-xs">{labelsOfUses(uses, gt).join(" · ")}</span>
  );
}

function AgentEditor({
  agent,
  agents,
  uses,
  skills,
  instanceServers,
  environmentId,
  projectId,
  folder,
  readOnly,
  save,
  onSaved,
}: {
  readonly agent: FactoryAgentSummary | null;
  readonly agents: ReadonlyArray<FactoryAgentSummary>;
  readonly uses: ReadonlyArray<FactoryAgentUse>;
  readonly skills: ReadonlyArray<string>;
  readonly instanceServers: ReadonlyArray<string>;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly folder: string;
  readonly readOnly: boolean;
  readonly save: FactorySave;
  readonly onSaved: (name: string | null) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [name, setName] = useState(agent?.name ?? "");
  const [draft, setDraft] = useState<FactoryAgentDraft>(() =>
    agent === null ? EMPTY_FACTORY_AGENT : readFactoryAgent(agent.content),
  );
  const [problems, setProblems] = useState<ReadonlyArray<FactoryDefinitionProblem>>([]);
  const [nameProblem, setNameProblem] = useState<string | null>(null);
  const [newServer, setNewServer] = useState("");
  const [busy, setBusy] = useState(false);
  const path = factoryAgentPath(name);
  const { byField, other } = splitFactoryAgentProblems(problems, path);
  const edit = (patch: Partial<FactoryAgentDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const toggle = (list: ReadonlyArray<string>, item: string, on: boolean) =>
    on ? [...list, item] : list.filter((entry) => entry !== item);
  const isNew = agent === null;
  const renamed = !isNew && name !== agent.name;
  // The fixer's role comes from its own name, so nothing else holds it.
  const heldBy = uses.filter((use) => use.kind !== "fixer");
  const [loaded] = useState(draft);
  useUnsavedChangesGuard(
    !busy && (name !== (agent?.name ?? "") || JSON.stringify(draft) !== JSON.stringify(loaded)),
  );

  const refuseInUse = (action: "remove" | "rename") => {
    toastManager.add({
      type: "error",
      title:
        action === "remove"
          ? gt("{agent} is still in use, so it can't be removed.", { agent: agent?.name ?? "" })
          : gt("{agent} is still in use, so it can't be renamed.", { agent: agent?.name ?? "" }),
      description: gt("Used by: {uses}. Point them at another agent first.", {
        uses: labelsOfUses(heldBy, gt).join(", "),
      }),
    });
  };

  const submit = async () => {
    if (!FACTORY_AGENT_NAME.test(name)) {
      setNameProblem(
        gt(
          "Use lowercase letters, digits and hyphens, starting with a letter, up to 40 characters.",
        ),
      );
      return;
    }
    if ((isNew || renamed) && agents.some((entry) => entry.name === name)) {
      setNameProblem(gt("Another agent is already called {name}.", { name }));
      return;
    }
    if (renamed && heldBy.length > 0) return refuseInUse("rename");
    setNameProblem(null);
    setBusy(true);
    const content = writeFactoryAgent(draft, agent?.content ?? "");
    const outcome = await save([
      ...(renamed ? [{ path: agent.path, content: null }] : []),
      { path, content },
    ]);
    setBusy(false);
    if (outcome.kind === "invalid") setProblems(outcome.problems);
    else if (outcome.kind === "written") onSaved(name);
  };

  const remove = async () => {
    if (agent === null) return;
    if (heldBy.length > 0) return refuseInUse("remove");
    const message = gt("Remove {agent}? Its file is deleted from {folder}/.", {
      agent: agent.name,
      folder,
    });
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return;
    setBusy(true);
    const outcome = await save([{ path: agent.path, content: null }]);
    setBusy(false);
    if (outcome.kind === "invalid") setProblems(outcome.problems);
    else if (outcome.kind === "written") onSaved(null);
  };

  const others = agents.filter((entry) => entry.name !== agent?.name);
  // Names the file lists but the folder lacks stay visible, so they can be unticked.
  const skillOptions = [...new Set([...skills, ...draft.skills])];
  const helperOptions = [...new Set([...others.map((entry) => entry.name), ...draft.canLaunch])];
  const servers = [...new Set([...instanceServers, ...draft.mcpServers])].toSorted();
  const extraTools = draft.tools.filter(
    (tool) => !(FACTORY_BUILT_IN_TOOLS as ReadonlyArray<string>).includes(tool),
  );
  const extraRemoved = draft.disallowedTools.filter(
    (tool) => !(FACTORY_BUILT_IN_TOOLS as ReadonlyArray<string>).includes(tool),
  );

  return (
    <form
      aria-label={isNew ? gt("New agent") : gt("Agent {name}", { name: agent.name })}
      className="flex min-w-0 flex-col gap-4 rounded-xl border bg-card p-4 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="font-semibold text-base">
            {isNew ? <T>New agent</T> : <span className="font-mono">{agent.name}</span>}
          </h2>
          <p className="text-muted-foreground text-xs">
            <T>
              Saved as{" "}
              <code className="font-mono">
                <Var>{`${folder}/${path}`}</Var>
              </code>
            </T>
          </p>
        </div>
        {isNew ? null : (
          <Button
            type="button"
            variant="ghost-destructive"
            size="sm"
            disabled={readOnly || busy}
            onClick={() => void remove()}
          >
            <T>Remove agent</T>
          </Button>
        )}
      </div>
      {other.length > 0 ? <FactoryProblemList problems={other} /> : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <Field
          id="agent-name"
          label={gt("Name")}
          problems={nameProblem === null ? [] : [nameProblem]}
        >
          <Input
            id="agent-name"
            font="mono"
            value={name}
            readOnly={readOnly}
            placeholder="reviewer"
            aria-invalid={nameProblem !== null || undefined}
            aria-describedby={nameProblem === null ? undefined : "agent-name-problem"}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field
          id="agent-description"
          label={gt("Role")}
          hint={gt("One line")}
          problems={byField.get("description")}
        >
          <Input
            id="agent-description"
            value={draft.description}
            readOnly={readOnly}
            placeholder={gt("Reviews the change against the task")}
            aria-invalid={byField.has("description") || undefined}
            aria-describedby={byField.has("description") ? "agent-description-problem" : undefined}
            onChange={(event) => edit({ description: event.target.value })}
          />
        </Field>
        <Field id="agent-model" label={gt("Model")} problems={byField.get("model")}>
          {/* The picker's trigger takes no id, so the label and the problem attach to its group. */}
          <div
            id="agent-model"
            role="group"
            aria-labelledby="agent-model-label"
            aria-describedby={byField.has("model") ? "agent-model-problem" : undefined}
          >
            <FactoryModelPicker
              environmentId={environmentId}
              projectId={projectId}
              value={draft.model}
              emptyLabel={gt("The project's default")}
              resetLabel={gt("Use the project default")}
              ariaLabel={gt("Model")}
              readOnly={readOnly}
              onChange={(model) => edit({ model })}
            />
          </div>
        </Field>
        <Field
          id="agent-runtime"
          label={gt("Permission asked for")}
          hint={gt("May be capped here")}
          problems={byField.get("runtimeMode")}
        >
          <Select
            value={draft.runtimeMode}
            disabled={readOnly}
            onValueChange={(value) => edit({ runtimeMode: value ?? "" })}
          >
            <SelectTrigger
              id="agent-runtime"
              size="sm"
              aria-invalid={byField.has("runtimeMode") || undefined}
            >
              <SelectValue>
                {draft.runtimeMode === ""
                  ? gt("The project's default")
                  : modeLabel(draft.runtimeMode, resolve)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="">{gt("The project's default")}</SelectItem>
              {FACTORY_RUNTIME_MODES.map((mode) => (
                <SelectItem key={mode.id} value={mode.id}>
                  {resolve(mode.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Field>
        <Field
          id="agent-timeout"
          label={gt("Time limit")}
          hint={gt("Per attempt")}
          problems={byField.get("timeout")}
        >
          <Input
            id="agent-timeout"
            value={draft.timeout}
            readOnly={readOnly}
            placeholder={gt("20 minutes")}
            aria-invalid={byField.has("timeout") || undefined}
            aria-describedby={byField.has("timeout") ? "agent-timeout-problem" : undefined}
            onChange={(event) => edit({ timeout: event.target.value })}
          />
        </Field>
        <div className="flex items-center gap-2 self-end pb-1.5">
          <Switch
            id="agent-plan"
            checked={draft.interactionMode === "plan"}
            disabled={readOnly}
            onCheckedChange={(checked) => edit({ interactionMode: checked ? "plan" : "" })}
          />
          <Label htmlFor="agent-plan">
            <T>Plan mode: read only, never edits</T>
          </Label>
        </div>
      </div>

      <Field
        id="agent-instructions"
        label={gt("Instructions")}
        hint={gt("Markdown. The agent's own system instructions.")}
        problems={byField.get("instructions")}
      >
        <Textarea
          id="agent-instructions"
          rows={10}
          value={draft.instructions}
          readOnly={readOnly}
          aria-invalid={byField.has("instructions") || undefined}
          aria-describedby={byField.has("instructions") ? "agent-instructions-problem" : undefined}
          onChange={(event) => edit({ instructions: event.target.value })}
        />
      </Field>

      <div className="grid gap-4 lg:grid-cols-2">
        <CheckList
          id="agent-disallowed-tools"
          label={gt("Tools it may not use")}
          hint={
            draft.disallowedTools.length === 0
              ? gt("None picked: every tool this instance has")
              : undefined
          }
          options={[...FACTORY_BUILT_IN_TOOLS, ...extraRemoved]}
          picked={draft.disallowedTools}
          readOnly={readOnly}
          problems={byField.get("disallowedTools")}
          onToggle={(item, on) =>
            edit({ disallowedTools: toggle(draft.disallowedTools, item, on) })
          }
        />
        {draft.tools.length === 0 ? null : (
          <CheckList
            id="agent-tools"
            label={gt("Only these tools")}
            hint={gt("Untick them all to give it every tool this instance has")}
            options={[...FACTORY_BUILT_IN_TOOLS, ...extraTools]}
            picked={draft.tools}
            readOnly={readOnly}
            problems={byField.get("tools")}
            onToggle={(item, on) => edit({ tools: toggle(draft.tools, item, on) })}
          />
        )}
        <CheckList
          id="agent-skills"
          label={gt("Skills")}
          hint={
            skills.length === 0
              ? gt("No skills in {folder} yet", { folder: `${folder}/skills/` })
              : undefined
          }
          options={skillOptions}
          warn={(skill) => (skills.includes(skill) ? null : gt("Not in the skills folder"))}
          picked={draft.skills}
          readOnly={readOnly}
          problems={byField.get("skills")}
          onToggle={(item, on) => edit({ skills: toggle(draft.skills, item, on) })}
        />
        <CheckList
          id="agent-mcp"
          label={gt("MCP servers")}
          hint={gt("Servers set up on this instance; the files only name them")}
          options={servers}
          picked={draft.mcpServers}
          readOnly={readOnly}
          problems={byField.get("mcpServers")}
          warn={(server) =>
            instanceServers.includes(server) ? null : gt("Not set up on this instance")
          }
          onToggle={(item, on) => edit({ mcpServers: toggle(draft.mcpServers, item, on) })}
          footer={
            readOnly ? null : (
              <div className="flex gap-2 pt-1">
                <Input
                  size="sm"
                  aria-label={gt("Add an MCP server by name")}
                  font="mono"
                  value={newServer}
                  placeholder="docs"
                  onChange={(event) => setNewServer(event.target.value)}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={newServer.trim() === "" || draft.mcpServers.includes(newServer.trim())}
                  onClick={() => {
                    edit({ mcpServers: [...draft.mcpServers, newServer.trim()] });
                    setNewServer("");
                  }}
                >
                  <T>Add</T>
                </Button>
              </div>
            )
          }
        />
        <CheckList
          id="agent-helpers"
          label={gt("Helpers it may launch")}
          hint={others.length === 0 ? gt("No other agents yet") : gt("None by default")}
          options={helperOptions}
          warn={(helper) =>
            helper === agent?.name
              ? gt("Can't launch itself")
              : agents.some((entry) => entry.name === helper)
                ? null
                : gt("No such agent")
          }
          picked={draft.canLaunch}
          readOnly={readOnly}
          problems={byField.get("canLaunch")}
          onToggle={(item, on) => edit({ canLaunch: toggle(draft.canLaunch, item, on) })}
        />
      </div>

      <p className="rounded-lg bg-muted/60 px-3 py-2 text-muted-foreground text-xs">
        {gt(
          "Its thread gets {tools, plural, =0 {{removed, plural, =0 {every tool this instance has} one {every tool but one} other {every tool but {removed}}}} one {only {tools} tool} other {only {tools} tools}}, {skills, plural, =0 {no skills of its own} one {{skills} skill} other {{skills} skills}}, {servers, plural, =0 {no MCP servers of its own} one {{servers} MCP server} other {{servers} MCP servers}} and may launch {helpers, plural, =0 {no helpers} one {{helpers} helper} other {{helpers} helpers}}.",
          {
            tools: draft.tools.length,
            removed: draft.disallowedTools.length,
            skills: draft.skills.length,
            servers: draft.mcpServers.length,
            helpers: draft.canLaunch.length,
          },
        )}
      </p>

      <div className="flex justify-end gap-2">
        <Button type="submit" size="sm" disabled={readOnly || busy}>
          {busy ? <Spinner size="sm" /> : null}
          {isNew ? <T>Add agent</T> : <T>Save</T>}
        </Button>
      </div>
    </form>
  );
}

function Field({
  id,
  label,
  hint,
  problems,
  children,
}: {
  readonly id: string;
  readonly label: string;
  readonly hint?: string | undefined;
  readonly problems: ReadonlyArray<string> | undefined;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id} id={`${id}-label`}>
        {label}
        {hint === undefined ? null : (
          <span className="font-normal text-muted-foreground"> · {hint}</span>
        )}
      </Label>
      {children}
      {problems === undefined || problems.length === 0 ? null : (
        <p
          id={`${id}-problem`}
          role="alert"
          className="flex gap-1 text-destructive-foreground text-xs"
        >
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
          <span>{problems.join(" ")}</span>
        </p>
      )}
    </div>
  );
}

function CheckList({
  id,
  label,
  hint,
  options,
  picked,
  readOnly,
  problems,
  warn,
  footer,
  onToggle,
}: {
  readonly id: string;
  readonly label: string;
  readonly hint?: string | undefined;
  readonly options: ReadonlyArray<string>;
  readonly picked: ReadonlyArray<string>;
  readonly readOnly: boolean;
  readonly problems: ReadonlyArray<string> | undefined;
  readonly warn?: (item: string) => string | null;
  readonly footer?: ReactNode;
  readonly onToggle: (item: string, on: boolean) => void;
}) {
  return (
    <fieldset
      className="flex min-w-0 flex-col gap-1.5"
      aria-describedby={problems?.length ? `${id}-problem` : undefined}
    >
      <legend className="mb-1.5 font-medium text-sm">
        {label}
        {hint === undefined ? null : (
          <span className="font-normal text-muted-foreground"> · {hint}</span>
        )}
      </legend>
      <div className="flex flex-wrap gap-x-4 gap-y-1.5">
        {options.map((item) => {
          const warning = warn?.(item) ?? null;
          return (
            <label key={item} className="flex items-center gap-1.5 font-mono text-xs">
              <Checkbox
                checked={picked.includes(item)}
                disabled={readOnly}
                onCheckedChange={(checked) => onToggle(item, checked === true)}
              />
              {item}
              {warning !== null && picked.includes(item) ? (
                <Badge variant="warning" size="sm" title={warning}>
                  {warning}
                </Badge>
              ) : null}
            </label>
          );
        })}
      </div>
      {footer}
      {problems === undefined || problems.length === 0 ? null : (
        <p
          id={`${id}-problem`}
          role="alert"
          className="flex gap-1 text-destructive-foreground text-xs"
        >
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
          <span>{problems.join(" ")}</span>
        </p>
      )}
    </fieldset>
  );
}
