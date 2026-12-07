import type { EnvironmentId, FactoryDefinitionFile, ProjectId } from "@t3tools/contracts";
import {
  factoryAgentNameOf,
  factorySkillNames,
  readFactoryAgent,
} from "@t3tools/shared/factoryAgentFile";
import {
  type FactoryCheckCommand,
  type FactoryStageDraft,
  type FactoryYamlEdit,
  FACTORY_PROJECT_PATH,
  editFactoryYaml,
  factoryDockerRunOf,
  factoryChecksNameOf,
  factoryWorkflowPath,
  readFactoryChecks,
  type FactoryMergeSettings,
  type FactoryReviewRisk,
  readFactoryMerge,
  readFactoryProject,
  readFactoryReviewModels,
  readFactoryWorkflow,
  withFactoryCheckStage,
  withFactoryReviewModel,
} from "@t3tools/shared/factorySetupFile";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { Field } from "~/components/settings/ScheduledTasksSettings";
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
import { requestConfirmDialog } from "~/confirmDialog";

import { FactoryRowMenu, FieldProblem } from "./FactorySetupControls";
import { FactoryModelPicker, FactoryModelReset } from "./FactoryModelPicker";
import type { FactorySave, FactorySaveOutcome } from "./FactoryProblemList";
import {
  FACTORY_RUNTIME_MODES,
  factoryAgentsOf,
  factoryProblemArea,
  factoryProblemText,
  modeLabel,
} from "./factorySetup.logic";
import { factoryFailureToast } from "./factoryToast";
import { useUnsavedChangesGuard } from "./useUnsavedChangesGuard";

interface SectionProps {
  readonly files: ReadonlyArray<FactoryDefinitionFile>;
  readonly readOnly: boolean;
  readonly save: FactorySave;
}

const contentOf = (files: ReadonlyArray<FactoryDefinitionFile>, path: string) =>
  files.find((file) => file.path === path)?.content ?? null;

/** Saves edits to one setup file; a change the setup refuses says why in plain words. */
function useApplyEdits({ files, save }: Pick<SectionProps, "files" | "save">) {
  const gt = useGT();
  const resolve = useMessages();
  return async (
    path: string,
    edits: ReadonlyArray<FactoryYamlEdit>,
  ): Promise<FactorySaveOutcome> => {
    const content = contentOf(files, path);
    const next = content === null ? null : editFactoryYaml(content, edits);
    if (next === null) {
      factoryFailureToast(
        gt("Could not change the setup"),
        gt("This part of the setup could not be read. Open the setup as text to fix it."),
      );
      return { kind: "failed" };
    }
    if (next === content) return { kind: "written" };
    const outcome = await save([{ path, content: next }]);
    if (outcome.kind === "invalid") {
      const first = outcome.problems.find((problem) => problem.severity === "error");
      factoryFailureToast(
        gt("Could not change the setup"),
        first === undefined
          ? gt("The setup would not work with this change.")
          : `${factoryProblemArea(first, resolve)}: ${factoryProblemText(first, resolve)}`,
      );
    }
    return outcome;
  };
}

/** A text setting applied when the field is left or Enter is pressed, as a settings row. */
function CommitInput({
  value,
  ariaLabel,
  placeholder,
  disabled,
  inputMode,
  onCommit,
}: {
  readonly value: string;
  readonly ariaLabel: string;
  readonly placeholder?: string;
  readonly disabled: boolean;
  readonly inputMode?: "numeric";
  /** Applies the value; a value it refuses or fails to save goes back to the one shown before. */
  readonly onCommit: (value: string) => Promise<FactorySaveOutcome> | null;
}) {
  const [draft, setDraft] = useState(value);
  const commit = async () => {
    if (draft.trim() === value) return;
    const outcome = await onCommit(draft.trim());
    if (outcome === null || outcome.kind !== "written") setDraft(value);
  };
  return (
    <Input
      size="sm"
      className="w-40"
      aria-label={ariaLabel}
      value={draft}
      placeholder={placeholder}
      disabled={disabled}
      inputMode={inputMode}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(event) => {
        if (event.key === "Enter") void commit();
        if (event.key === "Escape") setDraft(value);
      }}
    />
  );
}

export function FactoryProjectSection({
  environmentId,
  projectId,
  headerAction,
  ...props
}: SectionProps & {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** The setup's raw text button, as Keybindings puts its file button in its first section. */
  readonly headerAction?: ReactNode;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const apply = useApplyEdits(props);
  const content = contentOf(props.files, FACTORY_PROJECT_PATH);
  if (content === null) return null;
  const project = readFactoryProject(content);
  // A setup that names none asks for full access; the instance grants at most its own cap (D37).
  const askedMode = project.maxRuntimeMode === "" ? "full-access" : project.maxRuntimeMode;
  const agents = factoryAgentsOf(props.files).map((agent) => agent.name);
  const set = (path: ReadonlyArray<string>, value: unknown) =>
    apply(FACTORY_PROJECT_PATH, [{ path, value }]);
  const disabled = props.readOnly;
  return (
    <SettingsSection title={gt("Project defaults")} headerAction={headerAction}>
      <SettingsRow
        title={gt("Start Ready tasks on their own")}
        description={gt("Off: tasks wait in Ready until someone starts them.")}
        control={
          <Switch
            checked={project.autoStart}
            disabled={disabled}
            aria-label={gt("Start Ready tasks on their own")}
            onCheckedChange={(on) => void set(["runs", "autoStart"], on)}
          />
        }
      />
      <SettingsRow
        title={gt("Move new tasks to Ready")}
        description={gt("Off: new tasks wait in Backlog until someone moves them.")}
        control={
          <Switch
            checked={project.backlogToReady}
            disabled={disabled}
            aria-label={gt("Move new tasks to Ready")}
            onCheckedChange={(on) => void set(["runs", "backlogToReady"], on)}
          />
        }
      />
      <SettingsRow
        title={gt("Highest permission")}
        description={gt("The most any stage may ask for. This instance may grant less.")}
        control={
          <Select
            value={askedMode}
            disabled={disabled}
            onValueChange={(value) => {
              if (value) void set(["permissions", "maxRuntimeMode"], value);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("Highest permission")}>
              <SelectValue>{modeLabel(askedMode, resolve)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {FACTORY_RUNTIME_MODES.map((mode) => (
                <SelectItem key={mode.id} value={mode.id}>
                  {resolve(mode.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        title={gt("Default model")}
        description={gt("For agents that do not pick their own.")}
        resetAction={
          <FactoryModelReset
            value={project.model}
            emptyLabel={gt("Not set")}
            resetLabel={gt("Clear the default model")}
            readOnly={disabled}
            onReset={() =>
              void apply(FACTORY_PROJECT_PATH, [{ path: ["defaults", "model"], value: undefined }])
            }
          />
        }
        control={
          <FactoryModelPicker
            environmentId={environmentId}
            projectId={projectId}
            value={project.model}
            emptyLabel={gt("Not set")}
            resetLabel={gt("Clear the default model")}
            ariaLabel={gt("Default model")}
            readOnly={disabled}
            inRow
            onChange={(model) =>
              void apply(
                FACTORY_PROJECT_PATH,
                model === null
                  ? [{ path: ["defaults", "model"], value: undefined }]
                  : [
                      { path: ["defaults", "model", "instanceId"], value: model.instanceId },
                      { path: ["defaults", "model", "model"], value: model.model },
                    ],
              )
            }
          />
        }
      />
      <SettingsRow
        title={gt("Time limit")}
        description={gt("How long one attempt of a stage may run, unless the agent sets its own.")}
        control={
          <CommitInput
            key={project.timeout}
            value={project.timeout}
            ariaLabel={gt("Time limit")}
            placeholder={gt("2 hours")}
            disabled={disabled}
            onCommit={(value) => set(["defaults", "timeout"], value === "" ? undefined : value)}
          />
        }
      />
      <SettingsRow
        title={gt("Coordinator")}
        description={gt("The agent that picks the next stage after every event.")}
        control={
          <Select
            value={project.coordinator}
            disabled={disabled}
            onValueChange={(value) => {
              if (value) void set(["coordinator", "agent"], value);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("Coordinator")}>
              <SelectValue>{project.coordinator}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {agents.map((agent) => (
                <SelectItem key={agent} value={agent}>
                  {agent}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}

/** The stage titles a list names, in the workflow's words; a next list is a choice of one. */
const titlesOf = (
  names: ReadonlyArray<string>,
  stages: ReadonlyArray<FactoryStageDraft>,
  locale?: string,
) =>
  new Intl.ListFormat(locale, { type: "disjunction" }).format(
    names.map((name) => stages.find((stage) => stage.name === name)?.title || name),
  );

/**
 * An objective's checkpoints (D47): approving its breakdown before any task starts, and a review
 * at each milestone. Both on by default; turning one off lets the factory go on alone there.
 */
export function FactoryObjectivesSection(props: SectionProps) {
  const gt = useGT();
  const apply = useApplyEdits(props);
  const content = contentOf(props.files, FACTORY_PROJECT_PATH);
  if (content === null) return null;
  const project = readFactoryProject(content);
  const set = (key: "approveBreakdown" | "milestoneReview", on: boolean) =>
    apply(FACTORY_PROJECT_PATH, [{ path: ["objectives", key], value: on }]);
  return (
    <SettingsSection title={gt("Objectives")}>
      <SettingsRow
        title={gt("Approve the breakdown")}
        description={gt(
          "Off: the tasks the Planner breaks an objective into start without waiting for you.",
        )}
        control={
          <Switch
            checked={project.approveBreakdown}
            disabled={props.readOnly}
            aria-label={gt("Approve the breakdown")}
            onCheckedChange={(on) => void set("approveBreakdown", on)}
          />
        }
      />
      <SettingsRow
        title={gt("Review each milestone")}
        description={gt(
          "Off: the next milestone starts once the last one's tasks are merged, without a demo for you.",
        )}
        control={
          <Switch
            checked={project.milestoneReview}
            disabled={props.readOnly}
            aria-label={gt("Review each milestone")}
            onCheckedChange={(on) => void set("milestoneReview", on)}
          />
        }
      />
    </SettingsSection>
  );
}

export function FactoryWorkflowSection(props: SectionProps) {
  const gt = useGT();
  const locale = useLocale();
  const apply = useApplyEdits(props);
  const [editing, setEditing] = useState<string | null>(null);
  const projectContent = contentOf(props.files, FACTORY_PROJECT_PATH);
  const workflowName = projectContent === null ? "" : readFactoryProject(projectContent).workflow;
  const path = factoryWorkflowPath(workflowName);
  const content = contentOf(props.files, path);
  if (content === null) return null;
  const workflow = readFactoryWorkflow(content);
  const stages = workflow.stages;
  const disabled = props.readOnly;
  const setLimit = (key: "maxIterations" | "retries", value: string, min: number, max: number) => {
    if (value !== "" && !(/^\d+$/.test(value) && Number(value) >= min && Number(value) <= max)) {
      factoryFailureToast(
        gt("Could not change the setup"),
        gt("Use a whole number from {min} to {max}.", { min, max }),
      );
      return null;
    }
    return apply(path, [
      { path: ["limits", key], value: value === "" ? undefined : Number(value) },
    ]);
  };
  const describe = (stage: FactoryStageDraft) => {
    const next = titlesOf(stage.next, stages, locale);
    switch (stage.kind) {
      case "agent":
        return next === ""
          ? gt("Runs the agent {agent}.", { agent: stage.agent })
          : gt("Runs the agent {agent}, then {next}.", { agent: stage.agent, next });
      case "check":
        return next === "" ? gt("Runs the checks.") : gt("Runs the checks, then {next}.", { next });
      case "gate":
        return next === ""
          ? gt("Stops for your approval.")
          : gt("Stops for your approval, then {next}.", { next });
      case "pr":
        return gt("Opens the pull request and follows its review.");
      default:
        return gt("A stage the factory does not know.");
    }
  };
  const stage = stages.find((entry) => entry.name === editing) ?? null;
  return (
    <SettingsSection title={gt("Workflow")}>
      {stages.map((entry) => (
        <SettingsRow
          key={entry.name}
          title={entry.title || entry.name}
          description={describe(entry)}
          status={
            entry.optional ? (
              <T>Skipped when the task does not need it</T>
            ) : entry.name === workflow.start ? (
              <T>The first stage</T>
            ) : undefined
          }
          control={
            <>
              {entry.kind === "gate" ? (
                <Switch
                  checked={entry.enabled}
                  disabled={disabled}
                  aria-label={entry.title || entry.name}
                  onCheckedChange={(on) =>
                    void apply(path, [{ path: ["stages", entry.name, "enabled"], value: on }])
                  }
                />
              ) : null}
              <FactoryRowMenu
                label={gt("Actions for {stage}", { stage: entry.title || entry.name })}
                onEdit={() => setEditing(entry.name)}
              />
            </>
          }
        />
      ))}
      <SettingsRow
        title={gt("Coordinator turns per run")}
        description={gt("A run stops for you after this many moves.")}
        control={
          <CommitInput
            key={String(workflow.maxIterations)}
            value={workflow.maxIterations === null ? "" : String(workflow.maxIterations)}
            ariaLabel={gt("Coordinator turns per run")}
            inputMode="numeric"
            disabled={disabled}
            onCommit={(value) => setLimit("maxIterations", value, 1, 200)}
          />
        }
      />
      <SettingsRow
        title={gt("Rounds of fixes per stage")}
        description={gt("How often a failed stage is sent back before the task stops for you.")}
        control={
          <CommitInput
            key={String(workflow.retries)}
            value={workflow.retries === null ? "" : String(workflow.retries)}
            ariaLabel={gt("Rounds of fixes per stage")}
            inputMode="numeric"
            disabled={disabled}
            onCommit={(value) => setLimit("retries", value, 0, 10)}
          />
        }
      />
      {stage === null ? null : (
        <StageDialog
          key={stage.name}
          stage={stage}
          stages={stages}
          agents={factoryAgentsOf(props.files).map((agent) => agent.name)}
          checks={props.files.flatMap((file) => {
            const name = factoryChecksNameOf(file.path);
            return name === null ? [] : [name];
          })}
          readOnly={disabled}
          apply={(edits) => apply(path, edits)}
          onClose={() => setEditing(null)}
        />
      )}
    </SettingsSection>
  );
}

function StageDialog({
  stage,
  stages,
  agents,
  checks,
  readOnly,
  apply,
  onClose,
}: {
  readonly stage: FactoryStageDraft;
  readonly stages: ReadonlyArray<FactoryStageDraft>;
  readonly agents: ReadonlyArray<string>;
  readonly checks: ReadonlyArray<string>;
  readonly readOnly: boolean;
  readonly apply: (edits: ReadonlyArray<FactoryYamlEdit>) => Promise<FactorySaveOutcome>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(stage);
  const [busy, setBusy] = useState(false);
  useUnsavedChangesGuard(!busy && JSON.stringify(draft) !== JSON.stringify(stage));
  const edit = (patch: Partial<FactoryStageDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const others = stages.filter((entry) => entry.name !== stage.name);
  const at = (field: string) => ["stages", stage.name, field];
  const submit = async () => {
    setBusy(true);
    const outcome = await apply([
      { path: at("title"), value: draft.title.trim() === "" ? undefined : draft.title.trim() },
      // Guidance is often a block of lines; untouched, it keeps its form.
      ...(draft.guidance === stage.guidance
        ? []
        : [
            {
              path: at("guidance"),
              value: draft.guidance.trim() === "" ? undefined : draft.guidance.trim(),
            },
          ]),
      { path: at("next"), value: [...draft.next] },
      { path: at("onFail"), value: draft.onFail === "" ? undefined : draft.onFail },
      ...(stage.kind === "agent" ? [{ path: at("agent"), value: draft.agent }] : []),
      ...(stage.kind === "check" ? [{ path: at("check"), value: draft.check }] : []),
      ...(stage.kind === "agent" || stage.kind === "check"
        ? [{ path: at("optional"), value: draft.optional ? true : undefined }]
        : []),
      ...(stage.kind === "pr" ? [{ path: at("draft"), value: draft.draft }] : []),
    ]);
    setBusy(false);
    if (outcome.kind === "written") onClose();
  };
  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{gt("Edit {stage}", { stage: stage.title || stage.name })}</DialogTitle>
          <DialogDescription>
            <T>A stage of the workflow every task of this project runs.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="factory-stage-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <fieldset disabled={readOnly || busy} className="space-y-5">
              <Field label={gt("Title")} htmlFor="stage-title">
                <Input
                  id="stage-title"
                  value={draft.title}
                  onChange={(event) => edit({ title: event.target.value })}
                />
              </Field>
              {stage.kind === "agent" ? (
                <Field label={gt("Agent")} htmlFor="stage-agent">
                  <Select
                    value={draft.agent}
                    onValueChange={(value) => edit({ agent: value ?? "" })}
                  >
                    <SelectTrigger id="stage-agent" size="sm">
                      <SelectValue>{draft.agent}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {agents.map((agent) => (
                        <SelectItem key={agent} value={agent}>
                          {agent}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              ) : null}
              {stage.kind === "check" && checks.length > 1 ? (
                <Field label={gt("Checks")} htmlFor="stage-check">
                  <Select
                    value={draft.check}
                    onValueChange={(value) => edit({ check: value ?? "" })}
                  >
                    <SelectTrigger id="stage-check" size="sm">
                      <SelectValue>{draft.check}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {checks.map((check) => (
                        <SelectItem key={check} value={check}>
                          {check}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              ) : null}
              <fieldset className="space-y-1.5">
                <legend className="font-medium text-sm">
                  <T>Then</T>
                </legend>
                <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                  {others.map((entry) => (
                    <label
                      key={entry.name}
                      className="flex cursor-pointer items-center gap-2 text-sm has-data-disabled:cursor-default"
                    >
                      <Checkbox
                        checked={draft.next.includes(entry.name)}
                        onCheckedChange={(checked) =>
                          edit({
                            next:
                              checked === true
                                ? [...draft.next, entry.name]
                                : draft.next.filter((name) => name !== entry.name),
                          })
                        }
                      />
                      {entry.title || entry.name}
                    </label>
                  ))}
                </div>
              </fieldset>
              {stage.kind === "agent" || stage.kind === "check" ? (
                <Field label={gt("When it fails")} htmlFor="stage-on-fail">
                  <Select
                    value={draft.onFail}
                    onValueChange={(value) => edit({ onFail: value ?? "" })}
                  >
                    <SelectTrigger id="stage-on-fail" size="sm">
                      <SelectValue>
                        {draft.onFail === ""
                          ? gt("Stop for you")
                          : titlesOf([draft.onFail], stages)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="">{gt("Stop for you")}</SelectItem>
                      {others.map((entry) => (
                        <SelectItem key={entry.name} value={entry.name}>
                          {gt("Send back to {stage}", { stage: entry.title || entry.name })}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              ) : null}
              {stage.kind === "agent" || stage.kind === "check" ? (
                <div className="flex items-center gap-2">
                  <Switch
                    id="stage-optional"
                    checked={draft.optional}
                    onCheckedChange={(optional) => edit({ optional })}
                  />
                  <Label htmlFor="stage-optional">
                    <T>Skip it when the task does not need it</T>
                  </Label>
                </div>
              ) : null}
              {stage.kind === "pr" ? (
                <div className="flex items-center gap-2">
                  <Switch
                    id="stage-draft"
                    checked={draft.draft}
                    onCheckedChange={(on) => edit({ draft: on })}
                  />
                  <Label htmlFor="stage-draft">
                    <T>Open the pull request as a draft</T>
                  </Label>
                </div>
              ) : null}
              <Field
                label={gt("Guidance")}
                hint={gt("When the coordinator should run or skip it")}
                htmlFor="stage-guidance"
              >
                <Textarea
                  id="stage-guidance"
                  rows={4}
                  value={draft.guidance}
                  onChange={(event) => edit({ guidance: event.target.value })}
                />
              </Field>
            </fieldset>
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={busy} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button type="submit" form="factory-stage-form" size="sm" disabled={readOnly || busy}>
            {busy ? <Spinner size="sm" /> : null}
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

type CheckEditing = { readonly path: string; readonly index: number | null };

export function FactoryChecksSection(
  props: SectionProps & {
    /** Checks the project names that failed on its base branch when the starter tried them. */
    readonly failedOnBase?: ReadonlyArray<{
      readonly name: string;
      readonly source: string;
      readonly ran?: boolean;
      readonly tooLong?: boolean;
    }>;
    /** The starter read the project and found nothing to take checks from. */
    readonly foundNothing?: boolean;
  },
) {
  const gt = useGT();
  const resolve = useMessages();
  const apply = useApplyEdits(props);
  const [editing, setEditing] = useState<CheckEditing | null>(null);
  const checkStatusOf = (command: FactoryCheckCommand) => {
    const docker = factoryDockerRunOf(command.run);
    const time =
      command.timeout === "" ? null : gt("Time limit: {timeout}", { timeout: command.timeout });
    const where = docker === null ? null : gt("Runs in Docker: {image}", { image: docker.image });
    return time === null && where === null ? undefined : [where, time].filter(Boolean).join(" · ");
  };
  const checkFiles = props.files.filter((file) => factoryChecksNameOf(file.path) !== null);
  const failedOnBase = props.failedOnBase ?? [];
  /** The first check of a setup with none: its commands, and a stage after Build that runs them. */
  const addFirstCheck = async (fields: Record<string, unknown>): Promise<FactorySaveOutcome> => {
    const projectContent = contentOf(props.files, FACTORY_PROJECT_PATH);
    const workflowPath = factoryWorkflowPath(
      projectContent === null ? "" : readFactoryProject(projectContent).workflow,
    );
    const workflowContent = contentOf(props.files, workflowPath);
    const workflow =
      workflowContent === null ? null : withFactoryCheckStage(workflowContent, "project");
    const commands = editFactoryYaml("commands: []\n", [
      {
        path: ["commands", 0],
        value: Object.fromEntries(
          Object.entries(fields).filter(([, value]) => value !== undefined),
        ),
      },
    ]);
    if (workflow === null || commands === null) {
      factoryFailureToast(
        gt("Could not add the check"),
        gt(
          "The workflow has no Build stage to run checks after. Open the setup as text to add one.",
        ),
      );
      return { kind: "failed" };
    }
    const outcome = await props.save([
      { path: "checks/project.yaml", content: commands },
      { path: workflowPath, content: workflow },
    ]);
    if (outcome.kind === "invalid") {
      const first = outcome.problems.find((problem) => problem.severity === "error");
      factoryFailureToast(
        gt("Could not add the check"),
        first === undefined
          ? gt("The setup would not work with this change.")
          : `${factoryProblemArea(first, resolve)}: ${factoryProblemText(first, resolve)}`,
      );
    }
    return outcome;
  };
  if (checkFiles.length === 0)
    return (
      <SettingsSection
        title={gt("Checks")}
        headerAction={
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={props.readOnly}
            onClick={() => setEditing({ path: "checks/project.yaml", index: null })}
          >
            <PlusIcon className="size-3" />
            <T>New check</T>
          </Button>
        }
      >
        <SettingsRow
          title={gt("No checks yet")}
          description={
            failedOnBase.length === 0
              ? props.foundNothing === true
                ? gt(
                    "The project has no CI workflow and no build or test files to take checks from, so tasks build, review and open a pull request without running any. Add the command that builds or tests it with New check.",
                  )
                : gt(
                    "This setup runs no checks, so tasks build, review and open a pull request without running any. Add the command that builds or tests the project with New check.",
                  )
              : failedOnBase.every((check) => check.ran === false && check.tooLong !== true)
                ? gt(
                    "The project names the checks below, but this server could not run them: it lacks their tools and has no Docker image for them. Install the tools or Docker here, or add a command this server can run with New check.",
                  )
                : gt(
                    "The project names the checks below, but each one failed on its base branch when the starter tried it, so none is offered. Fix them in the project, or add a command that passes with New check.",
                  )
          }
        />
        {editing === null ? null : (
          <CheckDialog
            command={null}
            taken={[]}
            readOnly={props.readOnly}
            apply={addFirstCheck}
            onClose={() => setEditing(null)}
          />
        )}
        {failedOnBase.map((check) => (
          <SettingsRow
            key={check.name}
            title={check.name}
            description={check.source}
            status={
              check.tooLong === true
                ? gt("Too long for a check")
                : check.ran === false
                  ? gt("Could not run on this server")
                  : gt("Failed on the base branch")
            }
          />
        ))}
      </SettingsSection>
    );
  const disabled = props.readOnly;
  const removeCheck = async (path: string, index: number, name: string) => {
    const message = gt("Remove {check}? Tasks no longer run it.", { check: name });
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (confirmed) await apply(path, [{ path: ["commands", index], value: undefined }]);
  };
  return (
    <>
      {checkFiles.map((file) => {
        const checks = readFactoryChecks(file.content);
        const several = checkFiles.length > 1;
        const name = factoryChecksNameOf(file.path) ?? "";
        const editingHere = editing?.path === file.path ? editing : null;
        return (
          <SettingsSection
            key={file.path}
            title={several ? gt("Checks: {name}", { name }) : gt("Checks")}
            headerAction={
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={disabled}
                onClick={() => setEditing({ path: file.path, index: null })}
              >
                <PlusIcon className="size-3" />
                <T>New check</T>
              </Button>
            }
          >
            {checks.commands.map((command, index) => (
              <SettingsRow
                key={command.name}
                title={command.name}
                description={
                  <>
                    <span className="break-all font-mono">
                      {factoryDockerRunOf(command.run)?.run ?? command.run}
                    </span>
                    {command.source === "" ? null : (
                      <span className="mt-0.5 block">{command.source}</span>
                    )}
                  </>
                }
                status={checkStatusOf(command)}
                control={
                  <>
                    <Switch
                      checked={command.required}
                      disabled={disabled}
                      aria-label={gt("{check} must pass", { check: command.name })}
                      onCheckedChange={(on) =>
                        void apply(file.path, [
                          { path: ["commands", index, "required"], value: on ? undefined : false },
                        ])
                      }
                    />
                    <FactoryRowMenu
                      label={gt("Actions for {check}", { check: command.name })}
                      readOnly={disabled}
                      onEdit={() => setEditing({ path: file.path, index })}
                      onRemove={
                        checks.commands.length < 2
                          ? undefined
                          : () => void removeCheck(file.path, index, command.name)
                      }
                    />
                  </>
                }
              />
            ))}
            {editingHere === null ? null : (
              <CheckDialog
                key={`${file.path}:${editingHere.index ?? "new"}`}
                command={
                  editingHere.index === null ? null : (checks.commands[editingHere.index] ?? null)
                }
                taken={checks.commands
                  .filter((_, index) => index !== editingHere.index)
                  .map((command) => command.name)}
                readOnly={disabled}
                apply={(fields) => {
                  const at = editingHere.index;
                  // A new check is written whole; an edited one field by field, so the fields
                  // the dialog does not show (a working folder, comments) stay as written.
                  return apply(
                    file.path,
                    at === null
                      ? [
                          {
                            path: ["commands", checks.commands.length],
                            value: Object.fromEntries(
                              Object.entries(fields).filter(([, value]) => value !== undefined),
                            ),
                          },
                        ]
                      : Object.entries(fields).map(([key, value]) => ({
                          path: ["commands", at, key],
                          value,
                        })),
                  );
                }}
                onClose={() => setEditing(null)}
              />
            )}
          </SettingsSection>
        );
      })}
    </>
  );
}

const envText = (env: Readonly<Record<string, string>>) =>
  Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

const envOf = (text: string): Record<string, string> =>
  Object.fromEntries(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")).trim(), line.slice(line.indexOf("=") + 1)]),
  );

function CheckDialog({
  command,
  taken,
  readOnly,
  apply,
  onClose,
}: {
  readonly command: FactoryCheckCommand | null;
  readonly taken: ReadonlyArray<string>;
  readonly readOnly: boolean;
  /** Each field's new value; `undefined` leaves the field out. */
  readonly apply: (fields: Record<string, unknown>) => Promise<FactorySaveOutcome>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [name, setName] = useState(command?.name ?? "");
  const [run, setRun] = useState(command?.run ?? "");
  const [timeout, setTimeoutText] = useState(command?.timeout ?? "");
  const [required, setRequired] = useState(command?.required ?? true);
  const [env, setEnv] = useState(envText(command?.env ?? {}));
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useUnsavedChangesGuard(
    !busy &&
      (name !== (command?.name ?? "") ||
        run !== (command?.run ?? "") ||
        timeout !== (command?.timeout ?? "") ||
        required !== (command?.required ?? true) ||
        env !== envText(command?.env ?? {})),
  );
  const submit = async () => {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) {
      setProblem(
        gt(
          "Use lowercase letters, digits and hyphens, starting with a letter, up to 40 characters.",
        ),
      );
      return;
    }
    if (taken.includes(name)) {
      setProblem(gt("Another check is already called {name}.", { name }));
      return;
    }
    if (run.trim() === "") {
      setProblem(gt("Write the command to run."));
      return;
    }
    setProblem(null);
    const variables = envOf(env);
    setBusy(true);
    const outcome = await apply({
      name,
      run: run.trim(),
      timeout: timeout.trim() === "" ? undefined : timeout.trim(),
      env: Object.keys(variables).length === 0 ? undefined : variables,
      required: required ? undefined : false,
      // Where a command came from no longer holds once its text changes.
      ...(command !== null && run.trim() !== command.run ? { source: undefined } : {}),
    });
    setBusy(false);
    if (outcome.kind === "written") onClose();
  };
  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {command === null ? <T>New check</T> : gt("Edit {check}", { check: command.name })}
          </DialogTitle>
          <DialogDescription>
            <T>
              A command the factory runs in every task's worktree. A changed command asks you to
              approve it the first time it runs, except on a sealed instance.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="factory-check-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <fieldset disabled={readOnly || busy} className="space-y-5">
              <FieldProblem problems={problem === null ? [] : [problem]} />
              <Field label={gt("Name")} htmlFor="check-name">
                <Input
                  id="check-name"
                  value={name}
                  placeholder="tests"
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
              <Field label={gt("Command")} htmlFor="check-run">
                <Input
                  id="check-run"
                  font="mono"
                  value={run}
                  placeholder={gt("The command that builds or tests the project")}
                  onChange={(event) => setRun(event.target.value)}
                />
              </Field>
              <Field label={gt("Time limit")} htmlFor="check-timeout">
                <Input
                  id="check-timeout"
                  value={timeout}
                  placeholder={gt("10 minutes")}
                  onChange={(event) => setTimeoutText(event.target.value)}
                />
              </Field>
              <Field
                label={gt("Environment variables")}
                hint={gt("One per line, as NAME=value")}
                htmlFor="check-env"
              >
                <Textarea
                  id="check-env"
                  rows={3}
                  value={env}
                  onChange={(event) => setEnv(event.target.value)}
                />
              </Field>
              <div className="flex items-center gap-2">
                <Switch id="check-required" checked={required} onCheckedChange={setRequired} />
                <Label htmlFor="check-required">
                  <T>It must pass. Off: its result is reported on the task only.</T>
                </Label>
              </div>
            </fieldset>
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={busy} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button type="submit" form="factory-check-form" size="sm" disabled={readOnly || busy}>
            {busy ? <Spinner size="sm" /> : null}
            {command === null ? <T>Add check</T> : <T>Save</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** The `description` of a skill's front matter, never a line of its body. */
const skillDescriptionOf = (content: string) => {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] ?? "";
  return /^description:\s*(.+)$/m.exec(front)?.[1]?.replace(/^["']|["']$/g, "") ?? "";
};

export function FactorySkillsSection({
  files,
}: {
  readonly files: ReadonlyArray<FactoryDefinitionFile>;
}) {
  const gt = useGT();
  const skills = factorySkillNames(files);
  if (skills.length === 0) return null;
  const projectContent = contentOf(files, FACTORY_PROJECT_PATH);
  const shared = projectContent === null ? [] : readFactoryProject(projectContent).skills;
  const usedBy = (skill: string) =>
    files.flatMap((file) => {
      const agent = factoryAgentNameOf(file.path);
      return agent !== null && readFactoryAgent(file.content).skills.includes(skill) ? [agent] : [];
    });
  return (
    <SettingsSection title={gt("Skills")}>
      {skills.map((skill) => {
        const content = contentOf(files, `skills/${skill}/SKILL.md`) ?? "";
        const agents = usedBy(skill);
        return (
          <SettingsRow
            key={skill}
            title={skill}
            description={skillDescriptionOf(content)}
            status={
              shared.includes(skill)
                ? gt("Every agent gets it")
                : agents.length === 0
                  ? gt("No agent uses it")
                  : gt("Used by {agents}", { agents: agents.join(", ") })
            }
          />
        );
      })}
    </SettingsSection>
  );
}

const MERGE_LEVELS = [1, 2, 3] as const;

/**
 * Who merges the project's pull requests (D48), and the risks the factory may merge on its own.
 * Per project only (D57). Level 1 and no risk is the setup with no merge settings at all.
 */
export function FactoryMergeSection(props: SectionProps) {
  const gt = useGT();
  const apply = useApplyEdits(props);
  const content = contentOf(props.files, FACTORY_PROJECT_PATH);
  if (content === null) return null;
  const merge = readFactoryMerge(content);
  const levelLabel: Record<FactoryMergeSettings["level"], string> = {
    1: gt("You merge"),
    2: gt("The factory recommends, you merge"),
    3: gt("The factory merges"),
  };
  const levelDescription: Record<FactoryMergeSettings["level"], string> = {
    1: gt("The factory opens the pull request and follows its review. You merge it."),
    2: gt(
      "The task page and the pull request show whether every condition holds. You merge it from the task page.",
    ),
    3: gt(
      "The factory merges on its own when CI, checks, review and branch rules pass, for the risks you switch on below. The rest wait for you.",
    ),
  };
  const write = (level: FactoryMergeSettings["level"], allowRisks: ReadonlyArray<string>) =>
    apply(
      FACTORY_PROJECT_PATH,
      level === 1 && allowRisks.length === 0
        ? [{ path: ["merge"], value: undefined }]
        : [
            { path: ["merge", "level"], value: level },
            {
              path: ["merge", "allowRisks"],
              value: allowRisks.length === 0 ? undefined : [...allowRisks],
            },
          ],
    );
  const chooseLevel = async (level: FactoryMergeSettings["level"]) => {
    if (level === merge.level) return;
    if (level === 3) {
      const message =
        merge.allowRisks.length === 0
          ? gt(
              "Let the factory merge on its own? It merges nothing until you switch on a risk, then only pull requests whose CI, checks, review and branch rules all pass.",
            )
          : gt(
              "Let the factory merge on its own? It merges only pull requests of a risk you switched on, whose CI, checks, review and branch rules all pass.",
            );
      if (!((await requestConfirmDialog(message)) ?? window.confirm(message))) return;
    }
    await write(level, merge.allowRisks);
  };
  const risks: ReadonlyArray<{
    readonly risk: FactoryReviewRisk;
    readonly title: string;
    readonly label: string;
  }> = [
    {
      risk: "low",
      title: gt("Merge low-risk changes"),
      label: gt("Let the factory merge low-risk changes"),
    },
    {
      risk: "medium",
      title: gt("Merge medium-risk changes"),
      label: gt("Let the factory merge medium-risk changes"),
    },
    {
      risk: "high",
      title: gt("Merge high-risk changes"),
      label: gt("Let the factory merge high-risk changes"),
    },
  ];
  const raised = merge.level !== 1 || merge.allowRisks.length > 0;
  return (
    <SettingsSection
      title={gt("Merging", { $context: "settings heading: who merges pull requests" })}
    >
      <SettingsRow
        title={gt("Who merges pull requests")}
        description={levelDescription[merge.level]}
        resetAction={
          raised && !props.readOnly ? (
            <SettingResetButton
              ariaLabel={gt("Reset to you merging")}
              onClick={() => void write(1, [])}
            />
          ) : null
        }
        control={
          <Select
            value={String(merge.level)}
            disabled={props.readOnly}
            onValueChange={(value) => {
              const level = MERGE_LEVELS.find((entry) => String(entry) === value);
              if (level !== undefined) void chooseLevel(level);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("Who merges pull requests")}>
              <SelectValue>{levelLabel[merge.level]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {MERGE_LEVELS.map((level) => (
                <SelectItem key={level} value={String(level)}>
                  {levelLabel[level]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {/* The risks matter only when the factory merges on its own. */}
      {(merge.level === 3 ? risks : []).map((row) => (
        <SettingsRow
          key={row.risk}
          title={row.title}
          control={
            <Switch
              checked={merge.allowRisks.includes(row.risk)}
              disabled={props.readOnly}
              aria-label={row.label}
              onCheckedChange={(on) =>
                void write(
                  merge.level,
                  on
                    ? [...merge.allowRisks, row.risk]
                    : merge.allowRisks.filter((risk) => risk !== row.risk),
                )
              }
            />
          }
        />
      ))}
    </SettingsSection>
  );
}

type ReviewModel = { readonly instanceId: string; readonly model: string };

/**
 * The model the review of the whole run uses for each risk. A risk the setup leaves out keeps
 * the reviewer's own model.
 */
export function FactoryReviewSection(
  props: SectionProps & {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  },
) {
  const gt = useGT();
  const resolve = useMessages();
  const content = contentOf(props.files, FACTORY_PROJECT_PATH);
  if (content === null) return null;
  const models = readFactoryReviewModels(content);
  const emptyLabel = gt("Default model");
  const rows: ReadonlyArray<{ readonly risk: FactoryReviewRisk; readonly title: string }> = [
    { risk: "low", title: gt("Low risk") },
    { risk: "medium", title: gt("Medium risk") },
    { risk: "high", title: gt("High risk") },
  ];
  const write = async (risk: FactoryReviewRisk, model: ReviewModel | null) => {
    const next = withFactoryReviewModel(content, risk, model);
    if (next === null) {
      factoryFailureToast(
        gt("Could not change the setup"),
        gt("This part of the setup could not be read. Open the setup as text to fix it."),
      );
      return;
    }
    if (next === content) return;
    const outcome = await props.save([{ path: FACTORY_PROJECT_PATH, content: next }]);
    if (outcome.kind === "invalid") {
      const first = outcome.problems.find((problem) => problem.severity === "error");
      factoryFailureToast(
        gt("Could not change the setup"),
        first === undefined
          ? gt("The setup would not work with this change.")
          : `${factoryProblemArea(first, resolve)}: ${factoryProblemText(first, resolve)}`,
      );
    }
  };
  return (
    <SettingsSection title={gt("Review model by risk")}>
      {rows.map((row) => {
        const value = models[row.risk];
        const resetLabel = gt("Use the default model for {risk}", { risk: row.title });
        return (
          <SettingsRow
            key={row.risk}
            title={row.title}
            {...(row.risk === "high"
              ? { description: gt("Also used for a task not rated yet.") }
              : {})}
            resetAction={
              <FactoryModelReset
                value={value}
                emptyLabel={emptyLabel}
                resetLabel={resetLabel}
                readOnly={props.readOnly}
                onReset={() => void write(row.risk, null)}
              />
            }
            control={
              <FactoryModelPicker
                environmentId={props.environmentId}
                projectId={props.projectId}
                value={value}
                emptyLabel={emptyLabel}
                resetLabel={resetLabel}
                ariaLabel={gt("Review model for {risk}", { risk: row.title })}
                readOnly={props.readOnly}
                inRow
                onChange={(model) => void write(row.risk, model)}
              />
            }
          />
        );
      })}
    </SettingsSection>
  );
}
