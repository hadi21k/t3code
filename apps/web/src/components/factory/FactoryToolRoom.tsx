import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type FactoryTool,
  type FactoryToolKind,
  type FactoryTools,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { MoreHorizontalIcon, PencilIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";

import { Field } from "~/components/settings/ScheduledTasksSettings";
import { SecretInput } from "~/components/settings/SecretInput";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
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
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { requestConfirmDialog } from "~/confirmDialog";
import { useServerConfigs } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScopeDenied } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  FACTORY_TOOL_KIND_LABELS,
  type FactoryToolDraft,
  factoryRoomRows,
  factoryRoomWith,
  factoryToolDraftOf,
  factoryToolDraftProblem,
  factoryToolOf,
  newFactoryToolKey,
} from "./factoryToolRoom.logic";
import { factoryFailureToast } from "./factoryToast";

const KINDS: ReadonlyArray<FactoryToolKind> = ["mcp", "command", "api"];
const TARGET_EXAMPLES: Record<FactoryToolKind, string> = {
  mcp: "docker run -i --rm ghcr.io/github/github-mcp-server",
  command: "psql",
  api: "https://",
};

/** What a room tool can reach and change, as badges beside its kind. */
function FactoryToolBadges({ tool }: { readonly tool: FactoryTool }) {
  const gt = useGT();
  const resolve = useMessages();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span>{resolve(FACTORY_TOOL_KIND_LABELS[tool.kind])}</span>
      <Badge variant="outline">{tool.changes ? gt("Can change things") : gt("Read only")}</Badge>
      {tool.production ? <Badge variant="warning">{gt("Reaches production")}</Badge> : null}
      {tool.systems.length > 0 ? (
        <span>{gt("Reaches {systems}", { systems: tool.systems.join(", ") })}</span>
      ) : null}
    </div>
  );
}

/** A project's Tool Room as its environment's settings hold it, and how to save a new one. */
export function useFactoryRoom(environmentId: EnvironmentId, projectId: ProjectId) {
  const gt = useGT();
  const settings = useServerConfigs().get(environmentId)?.settings;
  // A tool is a command the server runs, so changing the room needs the providers scope.
  const denied = useEnvironmentScopeDenied(environmentId, AuthProvidersManageScope);
  const persist = useAtomCommand(serverEnvironment.updateSettings, {
    label: "factory tool room",
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  // Each change applies to the room the last one saved, so quick changes never undo each other.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const acknowledged = useRef<{
    readonly streamed: unknown;
    readonly settings: ServerSettings;
  } | null>(null);
  const latestSettings = () => {
    const streamed = appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));
    const saved = acknowledged.current;
    if (saved !== null && saved.streamed === streamed) return saved.settings;
    return streamed ?? settings;
  };
  const save = (change: (room: FactoryTools | undefined) => FactoryTools): Promise<boolean> => {
    const run = async () => {
      const current = latestSettings();
      if (current === undefined || current === null) {
        factoryFailureToast(
          gt("Could not save the Tool Room"),
          gt("This environment's settings have not loaded yet. Try again in a moment."),
        );
        return false;
      }
      const entry = current.projectSettingsOverrides[projectId];
      setSaving(true);
      const result = await persist({
        environmentId,
        input: {
          patch: {
            projectSettingsOverrides: {
              [projectId]: { ...entry, factoryTools: change(entry?.factoryTools) },
            },
          },
        },
      });
      setSaving(false);
      if (result._tag === "Success") {
        acknowledged.current = {
          streamed: appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
          settings: result.value,
        };
        return true;
      }
      factoryFailureToast(gt("Could not save the Tool Room"), result);
      return false;
    };
    const next = queue.current.then(run);
    queue.current = next.catch(() => undefined);
    return next;
  };
  return {
    room: settings?.projectSettingsOverrides[projectId]?.factoryTools,
    /** T3 Code's own MCP servers the project's chats get, which a room tool may not shadow. */
    serverNames: [
      ...Object.keys(settings?.mcpServers ?? {}),
      ...Object.keys(settings?.projectSettingsOverrides[projectId]?.mcpServers ?? {}),
    ],
    canChange: !denied && settings !== undefined,
    saving,
    save,
  };
}

/**
 * A project's Tool Room on its Settings > Factory page (D46, D56): its tools, by what they do,
 * reach and can change. Read-only tools reach every agent of the project; one that can change
 * things only the agents it is granted to. Tools and keys stay with this project.
 */
export function FactoryToolRoomSection({
  environmentId,
  projectId,
  agents,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** The setup's agents, for grants. */
  readonly agents: ReadonlyArray<string>;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const { room, serverNames, canChange, saving, save } = useFactoryRoom(environmentId, projectId);
  const locked = readOnly || !canChange;
  const [editor, setEditor] = useState<FactoryToolDraft | null>(null);
  const rows = factoryRoomRows(room);

  const remove = async (name: string) => {
    const message = gt(
      "Remove {name} from this project's Tool Room? Its agents stop getting it, and its keys are deleted.",
      { name },
    );
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (confirmed) await save((latest) => factoryRoomWith(latest, name, null));
  };
  const grant = (name: string, agent: string, on: boolean) =>
    void save((latest) => {
      const tool = latest?.[name];
      if (tool === undefined) return latest ?? {};
      const others = tool.grantedTo.filter((granted) => granted !== agent);
      return factoryRoomWith(latest, name, {
        ...tool,
        grantedTo: on ? [...others, agent] : others,
      });
    });

  return (
    <SettingsSection
      title={gt("Tool Room")}
      headerAction={
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={locked || saving}
          onClick={() => setEditor(factoryToolDraftOf(null, null))}
        >
          <PlusIcon className="size-3" />
          <T>New tool</T>
        </Button>
      }
    >
      {rows.length === 0 ? (
        <SettingsRow
          title={gt("No tools yet")}
          description={gt(
            "Add the tools this project's agents may use, say what each does and whether it can change anything. They stay with this project.",
          )}
        />
      ) : (
        rows.map((row) => (
          <SettingsRow
            key={row.name}
            title={row.name}
            description={row.tool.description}
            status={
              <div className="flex flex-col gap-1">
                <FactoryToolBadges tool={row.tool} />
                {row.unusable ? (
                  <span className="text-destructive">
                    {gt("No agent gets it until it is fixed: open Edit to see what is wrong.")}
                  </span>
                ) : !row.tool.changes ? (
                  <span>{gt("Every agent of this project gets it.")}</span>
                ) : row.tool.grantedTo.length === 0 ? (
                  <span>{gt("No agent is granted it yet.")}</span>
                ) : (
                  <span>
                    {gt("Granted to {agents}", { agents: row.tool.grantedTo.join(", ") })}
                  </span>
                )}
                {row.keysToSet.length > 0 ? (
                  <span className="text-destructive">
                    {gt("Set its keys before agents can use it: {keys}", {
                      keys: row.keysToSet.join(", "),
                    })}
                  </span>
                ) : null}
              </div>
            }
            control={
              <div className="flex items-center gap-2">
                {row.tool.changes ? (
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={locked || saving}
                          aria-label={gt("Agents granted {name}", { name: row.name })}
                        />
                      }
                    >
                      <T>Grant</T>
                    </MenuTrigger>
                    <MenuPopup align="end">
                      {/* A grant to an agent the setup no longer has stays listed, so it can go. */}
                      {[...new Set([...agents, ...row.tool.grantedTo])].map((agent) => (
                        <MenuCheckboxItem
                          key={agent}
                          disabled={locked || saving}
                          checked={row.tool.grantedTo.includes(agent)}
                          onCheckedChange={(on) => grant(row.name, agent, Boolean(on))}
                        >
                          {agent}
                        </MenuCheckboxItem>
                      ))}
                    </MenuPopup>
                  </Menu>
                ) : null}
                <FactoryToolMenu
                  name={row.name}
                  disabled={locked || saving}
                  onEdit={() => setEditor(factoryToolDraftOf(row.name, row.tool))}
                  onRemove={() => void remove(row.name)}
                />
              </div>
            }
          />
        ))
      )}
      {editor === null ? null : (
        <FactoryToolDialog
          key={editor.editing ?? editor.name}
          initial={editor}
          room={room}
          serverNames={serverNames}
          onSave={(draft) => {
            setEditor(null);
            // A refused save opens the dialog again with what was typed, unless another is open.
            void save((latest) =>
              factoryRoomWith(latest, draft.name.trim(), factoryToolOf(draft)),
            ).then((saved) => {
              if (!saved) setEditor((current) => current ?? draft);
            });
          }}
          onClose={() => setEditor(null)}
        />
      )}
    </SettingsSection>
  );
}

function FactoryToolMenu({
  name,
  disabled,
  onEdit,
  onRemove,
}: {
  readonly name: string;
  readonly disabled: boolean;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={disabled}
            aria-label={gt("Actions for {name}", { name })}
          />
        }
      >
        <MoreHorizontalIcon className="size-4" />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={onEdit}>
          <PencilIcon />
          <T>Edit</T>
        </MenuItem>
        <MenuSeparator />
        <MenuItem onClick={onRemove}>
          <Trash2Icon />
          <T context="verb, remove a tool from the Tool Room">Remove</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

function FactoryToolDialog({
  initial,
  room,
  serverNames,
  onSave,
  onClose,
}: {
  readonly initial: FactoryToolDraft;
  readonly room: FactoryTools | undefined;
  readonly serverNames: ReadonlyArray<string>;
  readonly onSave: (draft: FactoryToolDraft) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [draft, setDraft] = useState(initial);
  // An edit is checked from the first render, so what made a tool unusable shows at once.
  const [tried, setTried] = useState(initial.editing !== null);
  const edit = (change: Partial<FactoryToolDraft>) => setDraft({ ...draft, ...change });
  const problem = factoryToolDraftProblem(draft, room, serverNames);
  const fixed = draft.editing !== null;
  return (
    <Dialog
      open
      // A stray click outside would discard the draft; Escape and Cancel still close it.
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {draft.editing !== null ? gt("Edit {name}", { name: draft.editing }) : gt("New tool")}
          </DialogTitle>
          <DialogDescription>
            {gt(
              "This project's factory agents find it by this description. It and its keys stay with this project.",
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="min-w-0 space-y-5">
            <Field label={gt("Kind")}>
              <Select
                value={draft.kind}
                disabled={fixed}
                onValueChange={(value) => {
                  if (value) edit({ kind: value as FactoryToolKind });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt("Kind")}>
                  <SelectValue>{resolve(FACTORY_TOOL_KIND_LABELS[draft.kind])}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {KINDS.map((kind) => (
                    <SelectItem key={kind} value={kind}>
                      {resolve(FACTORY_TOOL_KIND_LABELS[kind])}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Field>
            <Field label={gt("Name")} hint={gt("How agents call it")} htmlFor="factory-tool-name">
              <Input
                id="factory-tool-name"
                value={draft.name}
                disabled={fixed}
                autoCapitalize="none"
                spellCheck={false}
                placeholder={gt("e.g. wiki")}
                onChange={(event) => edit({ name: event.target.value })}
              />
            </Field>
            <Field label={gt("What it does")} htmlFor="factory-tool-description">
              <Input
                id="factory-tool-description"
                value={draft.description}
                placeholder={gt("e.g. Searches the project wiki")}
                onChange={(event) => edit({ description: event.target.value })}
              />
            </Field>
            <Field
              label={
                draft.kind === "api"
                  ? gt("Address")
                  : draft.kind === "command"
                    ? gt("Command")
                    : gt("Command or address")
              }
              htmlFor="factory-tool-target"
            >
              <Input
                id="factory-tool-target"
                value={draft.target}
                autoCapitalize="none"
                spellCheck={false}
                placeholder={TARGET_EXAMPLES[draft.kind]}
                onChange={(event) => edit({ target: event.target.value })}
              />
            </Field>
            <Field
              label={gt("Systems it reaches")}
              hint={gt("Separated by commas")}
              htmlFor="factory-tool-systems"
            >
              <Input
                id="factory-tool-systems"
                value={draft.systems}
                placeholder={gt("e.g. GitHub, Grafana")}
                onChange={(event) => edit({ systems: event.target.value })}
              />
            </Field>
            <SwitchField
              id="factory-tool-changes"
              label={gt("Can change things")}
              description={
                draft.production
                  ? gt(
                      "A tool that reaches production only reads: a change there is yours to make.",
                    )
                  : gt(
                      "Only the agents a project grants it to get it. Read-only tools reach every agent.",
                    )
              }
              checked={draft.changes && !draft.production}
              disabled={draft.production}
              onChange={(changes) => edit({ changes })}
            />
            <SwitchField
              id="factory-tool-production"
              label={gt("Reaches production")}
              description={gt("Give it keys that cannot write. Agents only read production.")}
              checked={draft.production}
              onChange={(production) => edit({ production })}
            />
            <Field
              label={gt("Keys")}
              hint={
                draft.kind === "mcp"
                  ? gt("Environment variables or headers, kept in the secret store")
                  : gt("Environment variables agents get, kept in the secret store")
              }
            >
              <div className="space-y-2">
                {draft.keys.map((key, index) => (
                  <div key={key.id} className="flex items-center gap-2">
                    <Input
                      className="w-52 shrink-0"
                      aria-label={gt("Key name")}
                      value={key.name}
                      autoCapitalize="none"
                      spellCheck={false}
                      // oxlint-disable-next-line t3code/no-untranslated-copy -- a variable name stays English
                      placeholder="API_TOKEN"
                      onChange={(event) =>
                        edit({
                          keys: draft.keys.map((other, at) =>
                            at === index ? { ...other, name: event.target.value } : other,
                          ),
                        })
                      }
                    />
                    <SecretInput
                      aria-label={gt("Key value")}
                      configured={key.stored}
                      value={key.value}
                      onChange={(event) =>
                        edit({
                          keys: draft.keys.map((other, at) =>
                            at === index ? { ...other, value: event.target.value } : other,
                          ),
                        })
                      }
                    />
                    <Button
                      size="icon-sm"
                      variant="ghost-destructive"
                      aria-label={gt("Remove the key {name}", { name: key.name })}
                      onClick={() => edit({ keys: draft.keys.filter((_, at) => at !== index) })}
                    >
                      <XIcon />
                    </Button>
                  </div>
                ))}
                <Button
                  size="xs"
                  variant="ghost-muted"
                  onClick={() => edit({ keys: [...draft.keys, newFactoryToolKey()] })}
                >
                  <PlusIcon className="size-3" />
                  <T>Add a key</T>
                </Button>
              </div>
            </Field>
            {tried && problem !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {resolve(problem)}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            size="sm"
            onClick={() => {
              setTried(true);
              if (problem === null) onSave(draft);
            }}
          >
            {draft.editing !== null ? gt("Save tool") : gt("Add tool")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** A switch with its label and one line, as the scheduled task dialog lays out "Enabled". */
function SwitchField({
  id,
  label,
  description,
  checked,
  disabled = false,
  onChange,
}: {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0 space-y-1">
        <Label htmlFor={id}>{label}</Label>
        <p id={`${id}-description`} className="text-sm text-muted-foreground">
          {description}
        </p>
      </div>
      <Switch
        id={id}
        aria-describedby={`${id}-description`}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(on) => onChange(Boolean(on))}
      />
    </div>
  );
}
