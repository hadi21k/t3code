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
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Field } from "~/components/settings/ScheduledTasksSettings";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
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
import { useServerConfigs } from "~/state/entities";

import {
  FACTORY_BUILT_IN_TOOLS,
  FACTORY_RUNTIME_MODES,
  type FactoryAgentSummary,
  factoryAgentsOf,
  modeLabel,
  factoryProblemArea,
  factoryProblemText,
  splitFactoryAgentProblems,
} from "./factorySetup.logic";
import { FactoryModelPicker, useFactoryModelName } from "./FactoryModelPicker";
import { type FactorySave, FactoryProblemList } from "./FactoryProblemList";
import { FactoryRowMenu, FieldProblem } from "./FactorySetupControls";
import { factoryFailureToast } from "./factoryToast";
import { useUnsavedChangesGuard } from "./useUnsavedChangesGuard";

/** The dialog's subject: an agent by name, or a new one. */
type Editing = { readonly kind: "agent"; readonly name: string } | { readonly kind: "new" };

/** The project's agents as settings rows; one agent is edited in a dialog, as Settings does. */
export function FactoryAgentsPanel({
  environmentId,
  projectId,
  files,
  readOnly,
  save,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly files: ReadonlyArray<FactoryDefinitionFile>;
  readonly readOnly: boolean;
  readonly save: FactorySave;
}) {
  const gt = useGT();
  const agents = factoryAgentsOf(files);
  const uses = factoryAgentUses(files);
  const [editing, setEditing] = useState<Editing | null>(null);
  const modelName = useFactoryModelName(environmentId, projectId);
  const instanceServers = Object.keys(
    useServerConfigs().get(environmentId)?.settings.mcpServers ?? {},
  );
  const agent =
    editing?.kind === "agent"
      ? (agents.find((entry) => entry.name === editing.name) ?? null)
      : null;
  const resolve = useMessages();
  const removeAgent = async (entry: FactoryAgentSummary) => {
    // The fixer's role comes from its own name, so nothing else holds it.
    const heldBy = (uses.get(entry.name) ?? []).filter((use) => use.kind !== "fixer");
    if (heldBy.length > 0) return refuseAgentInUse(gt, entry.name, heldBy, "remove");
    const message = gt("Remove {agent}? Stages can no longer run it.", { agent: entry.name });
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return;
    const outcome = await save([{ path: entry.path, content: null }]);
    if (outcome.kind !== "invalid") return;
    const first = outcome.problems.find((problem) => problem.severity === "error");
    factoryFailureToast(
      gt("Could not remove {agent}", { agent: entry.name }),
      first === undefined
        ? gt("The setup would not work without it.")
        : `${factoryProblemArea(first, resolve)}: ${factoryProblemText(first, resolve)}`,
    );
  };

  return (
    <SettingsSection
      title={gt("Agents")}
      headerAction={
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={readOnly}
          onClick={() => setEditing({ kind: "new" })}
        >
          <PlusIcon className="size-3" />
          <T>New agent</T>
        </Button>
      }
    >
      {agents.length === 0 ? (
        <SettingsRow
          title={gt("No agents")}
          description={gt("Add the agents the workflow's stages run.")}
        />
      ) : (
        agents.map((entry) => (
          <SettingsRow
            key={entry.name}
            title={entry.name}
            description={entry.description}
            status={<UseLine uses={uses.get(entry.name) ?? []} />}
            control={
              <>
                {entry.model === null ? null : (
                  <span className="truncate text-muted-foreground text-xs">
                    {modelName(
                      readFactoryAgent(entry.content).model ?? {
                        instanceId: "",
                        model: entry.model,
                      },
                    )}
                  </span>
                )}
                <FactoryRowMenu
                  label={gt("Actions for {agent}", { agent: entry.name })}
                  disabled={readOnly}
                  onEdit={() => setEditing({ kind: "agent", name: entry.name })}
                  onRemove={() => void removeAgent(entry)}
                />
              </>
            }
          />
        ))
      )}
      {editing === null || (editing.kind === "agent" && agent === null) ? null : (
        <AgentDialog
          key={editing.kind === "new" ? "\0new" : editing.name}
          agent={agent}
          agents={agents}
          uses={agent === null ? [] : (uses.get(agent.name) ?? [])}
          skills={factorySkillNames(files)}
          instanceServers={instanceServers}
          environmentId={environmentId}
          projectId={projectId}
          readOnly={readOnly}
          save={save}
          onClose={() => setEditing(null)}
        />
      )}
    </SettingsSection>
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
  if (uses.length === 0) return <T>Not used by any stage</T>;
  return <>{labelsOfUses(uses, gt).join(" · ")}</>;
}

function AgentDialog({
  agent,
  agents,
  uses,
  skills,
  instanceServers,
  environmentId,
  projectId,
  readOnly,
  save,
  onClose,
}: {
  readonly agent: FactoryAgentSummary | null;
  readonly agents: ReadonlyArray<FactoryAgentSummary>;
  readonly uses: ReadonlyArray<FactoryAgentUse>;
  readonly skills: ReadonlyArray<string>;
  readonly instanceServers: ReadonlyArray<string>;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly readOnly: boolean;
  readonly save: FactorySave;
  readonly onClose: () => void;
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
  const { byField, other } = splitFactoryAgentProblems(problems, path, resolve);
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

  const refuseInUse = (action: "rename") => refuseAgentInUse(gt, agent?.name ?? "", heldBy, action);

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
    else if (outcome.kind === "written") onClose();
  };

  const others = agents.filter((entry) => entry.name !== agent?.name);
  // Names the agent lists but the setup lacks stay visible, so they can be unticked.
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
    <Dialog
      open
      // A stray click outside would discard the unsaved draft; Escape and Cancel still close it.
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {isNew ? <T>New agent</T> : gt("Edit {agent}", { agent: agent.name })}
          </DialogTitle>
          <DialogDescription>
            <T>An agent runs a stage of the workflow in its own thread.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="factory-agent-form"
            aria-label={isNew ? gt("New agent") : gt("Agent {name}", { name: agent.name })}
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <fieldset disabled={readOnly || busy} className="space-y-5">
              {other.length > 0 ? <FactoryProblemList problems={other} /> : null}
              <div className="grid gap-5 sm:grid-cols-2">
                <Field label={gt("Name")} htmlFor="agent-name">
                  <Input
                    id="agent-name"
                    value={name}
                    placeholder="reviewer"
                    aria-invalid={nameProblem !== null || undefined}
                    onChange={(event) => setName(event.target.value)}
                  />
                  <FieldProblem problems={nameProblem === null ? [] : [nameProblem]} />
                </Field>
                <Field label={gt("Role")} hint={gt("One line")} htmlFor="agent-description">
                  <Input
                    id="agent-description"
                    value={draft.description}
                    placeholder={gt("Reviews the change against the task")}
                    aria-invalid={byField.has("description") || undefined}
                    onChange={(event) => edit({ description: event.target.value })}
                  />
                  <FieldProblem problems={byField.get("description")} />
                </Field>
                <Field label={gt("Model")}>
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
                  <FieldProblem problems={byField.get("model")} />
                </Field>
                <Field
                  label={gt("Permission asked for")}
                  hint={gt("May be capped here")}
                  htmlFor="agent-runtime"
                >
                  <Select
                    value={draft.runtimeMode}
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
                  <FieldProblem problems={byField.get("runtimeMode")} />
                </Field>
                <Field label={gt("Time limit")} hint={gt("Per attempt")} htmlFor="agent-timeout">
                  <Input
                    id="agent-timeout"
                    value={draft.timeout}
                    placeholder={gt("20 minutes")}
                    aria-invalid={byField.has("timeout") || undefined}
                    onChange={(event) => edit({ timeout: event.target.value })}
                  />
                  <FieldProblem problems={byField.get("timeout")} />
                </Field>
                <div className="flex items-center gap-2 self-end pb-1.5">
                  <Switch
                    id="agent-plan"
                    checked={draft.interactionMode === "plan"}
                    onCheckedChange={(checked) => edit({ interactionMode: checked ? "plan" : "" })}
                  />
                  <Label htmlFor="agent-plan">
                    <T>Plan mode: read only, never edits</T>
                  </Label>
                </div>
              </div>

              <Field
                label={gt("Instructions")}
                hint={gt("Markdown. The agent's own system instructions.")}
                htmlFor="agent-instructions"
              >
                <Textarea
                  id="agent-instructions"
                  rows={10}
                  value={draft.instructions}
                  aria-invalid={byField.has("instructions") || undefined}
                  onChange={(event) => edit({ instructions: event.target.value })}
                />
                <FieldProblem problems={byField.get("instructions")} />
              </Field>

              <CheckList
                label={gt("Tools it may not use")}
                hint={
                  draft.disallowedTools.length === 0
                    ? gt("None picked: every tool this instance has")
                    : undefined
                }
                options={[...FACTORY_BUILT_IN_TOOLS, ...extraRemoved]}
                picked={draft.disallowedTools}
                problems={byField.get("disallowedTools")}
                onToggle={(item, on) =>
                  edit({ disallowedTools: toggle(draft.disallowedTools, item, on) })
                }
              />
              {draft.tools.length === 0 ? null : (
                <CheckList
                  label={gt("Only these tools")}
                  hint={gt("Untick them all to give it every tool this instance has")}
                  options={[...FACTORY_BUILT_IN_TOOLS, ...extraTools]}
                  picked={draft.tools}
                  problems={byField.get("tools")}
                  onToggle={(item, on) => edit({ tools: toggle(draft.tools, item, on) })}
                />
              )}
              <CheckList
                label={gt("Skills")}
                hint={skills.length === 0 ? gt("No skills in the setup yet") : undefined}
                options={skillOptions}
                warn={(skill) =>
                  skills.includes(skill) ? null : gt("Not among the setup's skills")
                }
                picked={draft.skills}
                problems={byField.get("skills")}
                onToggle={(item, on) => edit({ skills: toggle(draft.skills, item, on) })}
              />
              <CheckList
                label={gt("MCP servers")}
                hint={gt("Servers set up on this instance")}
                options={servers}
                picked={draft.mcpServers}
                problems={byField.get("mcpServers")}
                warn={(server) =>
                  instanceServers.includes(server) ? null : gt("Not set up on this instance")
                }
                onToggle={(item, on) => edit({ mcpServers: toggle(draft.mcpServers, item, on) })}
                footer={
                  <div className="flex gap-2 pt-1">
                    <Input
                      size="sm"
                      aria-label={gt("Add an MCP server by name")}
                      value={newServer}
                      placeholder="docs"
                      onChange={(event) => setNewServer(event.target.value)}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={
                        newServer.trim() === "" || draft.mcpServers.includes(newServer.trim())
                      }
                      onClick={() => {
                        edit({ mcpServers: [...draft.mcpServers, newServer.trim()] });
                        setNewServer("");
                      }}
                    >
                      <T>Add</T>
                    </Button>
                  </div>
                }
              />
              <CheckList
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
                problems={byField.get("canLaunch")}
                onToggle={(item, on) => edit({ canLaunch: toggle(draft.canLaunch, item, on) })}
              />

              <p className="text-muted-foreground text-xs">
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
            </fieldset>
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={busy} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button type="submit" form="factory-agent-form" size="sm" disabled={readOnly || busy}>
            {busy ? <Spinner size="sm" /> : null}
            {isNew ? <T>Add agent</T> : <T>Save</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Says who still names the agent, so the owner points them elsewhere first. */
function refuseAgentInUse(
  gt: ReturnType<typeof useGT>,
  agent: string,
  heldBy: ReadonlyArray<FactoryAgentUse>,
  action: "remove" | "rename",
) {
  toastManager.add({
    type: "error",
    title:
      action === "remove"
        ? gt("{agent} is still in use, so it can't be removed.", { agent })
        : gt("{agent} is still in use, so it can't be renamed.", { agent }),
    description: gt("Used by: {uses}. Point them at another agent first.", {
      uses: labelsOfUses(heldBy, gt).join(", "),
    }),
  });
}

function CheckList({
  label,
  hint,
  options,
  picked,
  problems,
  warn,
  footer,
  onToggle,
}: {
  readonly label: string;
  readonly hint?: string | undefined;
  readonly options: ReadonlyArray<string>;
  readonly picked: ReadonlyArray<string>;
  readonly problems: ReadonlyArray<string> | undefined;
  readonly warn?: (item: string) => string | null;
  readonly footer?: ReactNode;
  readonly onToggle: (item: string, on: boolean) => void;
}) {
  return (
    <fieldset className="space-y-1.5">
      <legend className="flex w-full items-baseline justify-between font-medium text-sm">
        <span>{label}</span>
        {hint === undefined ? null : (
          <span className="font-normal text-2xs text-muted-foreground/80">{hint}</span>
        )}
      </legend>
      <div className="flex flex-wrap gap-x-4 gap-y-1.5">
        {options.map((item) => {
          const warning = warn?.(item) ?? null;
          return (
            <label
              key={item}
              className="flex cursor-pointer items-center gap-2 text-xs has-data-disabled:cursor-default"
            >
              <Checkbox
                checked={picked.includes(item)}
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
      <FieldProblem problems={problems} />
    </fieldset>
  );
}
