import type { FactoryTool, FactoryToolKind, ServerSettings } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { MoreHorizontalIcon, PencilIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState } from "react";

import { useSingleServerTarget } from "~/components/settings/FactorySettingsRows";
import { Field } from "~/components/settings/ScheduledTasksSettings";
import { SecretInput } from "~/components/settings/SecretInput";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "~/components/settings/useScopedSettings";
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
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { requestConfirmDialog } from "~/confirmDialog";

import {
  FACTORY_TOOL_KIND_LABELS,
  type FactoryToolDraft,
  factoryRoomRows,
  factoryToolDraftOf,
  factoryToolDraftProblem,
  factoryToolPatch,
  newFactoryToolKey,
} from "./factoryToolRoom.logic";

const KINDS: ReadonlyArray<FactoryToolKind> = ["mcp", "command", "api"];
const TARGET_EXAMPLES: Record<FactoryToolKind, string> = {
  mcp: "docker run -i --rm ghcr.io/github/github-mcp-server",
  command: "psql",
  api: "https://",
};

/** What a room tool can reach and change, as badges beside its kind. */
export function FactoryToolBadges({ tool }: { readonly tool: FactoryTool }) {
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

/**
 * The instance's Tool Room in Settings > Factory: tools described once, by what they do, reach
 * and can change, for every project that opts in (D46). MCP servers T3 Code runs are listed
 * too, so describing one reuses its command and keys.
 */
export function FactoryToolRoomSection() {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { spansSeveral } = useSingleServerTarget();
  const [editor, setEditor] = useState<FactoryToolDraft | null>(null);
  const rows = factoryRoomRows(settings);
  const remove = async (name: string, tool: FactoryTool) => {
    const message =
      tool.kind === "mcp"
        ? gt(
            "Remove {name} from the Tool Room? Factory agents stop getting it. Its MCP server stays on this server.",
            { name },
          )
        : gt(
            "Remove {name} from the Tool Room? Factory agents stop getting it, and its keys are deleted.",
            {
              name,
            },
          );
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (confirmed) updateSettings({ factoryTools: { [name]: null } });
  };
  return (
    <SettingsSection
      title={gt("Tool Room")}
      headerAction={
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={spansSeveral}
          onClick={() => setEditor(factoryToolDraftOf(null, null, false))}
        >
          <PlusIcon className="size-3" />
          <T>New tool</T>
        </Button>
      }
    >
      {spansSeveral ? (
        <SettingsRow
          title={gt("Each server keeps its own Tool Room")}
          description={gt("Select one environment to see and change its tools.")}
        />
      ) : rows.length === 0 ? (
        <SettingsRow
          title={gt("No tools yet")}
          description={gt(
            "Add a tool once, say what it does and whether it can change anything, and every project that opts in gets it.",
          )}
        />
      ) : (
        rows.map((row) =>
          row.tool === null ? (
            <SettingsRow
              key={row.name}
              title={row.name}
              description={gt("An MCP server on this server that factory agents cannot find yet.")}
              control={
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setEditor(factoryToolDraftOf(row.name, null, true))}
                >
                  <T>Describe</T>
                </Button>
              }
            />
          ) : (
            <SettingsRow
              key={row.name}
              title={row.name}
              description={row.tool.description}
              status={
                <div className="flex flex-col gap-1">
                  <FactoryToolBadges tool={row.tool} />
                  {row.serverMissing ? (
                    <span className="text-destructive">
                      {gt(
                        "Its MCP server is gone from this server's settings, so no agent gets it.",
                      )}
                    </span>
                  ) : null}
                </div>
              }
              control={
                <FactoryToolMenu
                  name={row.name}
                  onEdit={() => setEditor(factoryToolDraftOf(row.name, row.tool, false))}
                  onRemove={() => row.tool && void remove(row.name, row.tool)}
                />
              }
            />
          ),
        )
      )}
      {editor === null ? null : (
        <FactoryToolDialog
          key={editor.editing ?? editor.name}
          initial={editor}
          settings={settings}
          onSave={(draft) => {
            setEditor(null);
            // A refused save opens the dialog again with what was typed, unless another is open.
            updateSettings(factoryToolPatch(draft), {
              onFailed: () => setEditor((current) => current ?? draft),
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
  onEdit,
  onRemove,
}: {
  readonly name: string;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button size="icon-sm" variant="ghost" aria-label={gt("Actions for {name}", { name })} />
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
  settings,
  onSave,
  onClose,
}: {
  readonly initial: FactoryToolDraft;
  readonly settings: Pick<ServerSettings, "factoryTools" | "mcpServers">;
  readonly onSave: (draft: FactoryToolDraft) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [draft, setDraft] = useState(initial);
  const [tried, setTried] = useState(false);
  const edit = (change: Partial<FactoryToolDraft>) => setDraft({ ...draft, ...change });
  const problem = factoryToolDraftProblem(draft, settings);
  const fixed = draft.editing !== null || draft.existingServer;
  const showsKeys = !(draft.kind === "mcp" && draft.existingServer);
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
            {draft.editing !== null
              ? gt("Edit {name}", { name: draft.editing })
              : draft.existingServer
                ? gt("Describe {name}", { name: draft.name })
                : gt("New tool")}
          </DialogTitle>
          <DialogDescription>
            {gt(
              "Factory agents of projects that use it find it by this description. Its keys stay on this server.",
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
            {draft.kind === "mcp" && draft.existingServer ? null : (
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
            )}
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
            {showsKeys ? (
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
                        configured={key.storedAs !== null}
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
            ) : null}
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
