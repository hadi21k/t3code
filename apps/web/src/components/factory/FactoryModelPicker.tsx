import type { EnvironmentId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { useEnvironmentSettings } from "~/hooks/useSettings";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";

import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { getDisplayModelName } from "../chat/providerIconUtils";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingResetButton } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";

export type FactoryModelValue = { readonly instanceId: string; readonly model: string };

/** A model's name as the picker shows it; a model this instance does not list stays as written. */
export function useFactoryModelName(environmentId: EnvironmentId, projectId: ProjectId) {
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const options = getCustomModelOptionsByInstance(settings, providers);
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  return (value: FactoryModelValue) => {
    const option =
      (
        options.get(value.instanceId as ProviderInstanceId) ??
        options.get((entries[0]?.instanceId ?? "") as ProviderInstanceId) ??
        []
      ).find((candidate) => candidate.slug === value.model) ??
      // A model named without its instance (a benchmark's record): any instance that lists it.
      (value.instanceId === ""
        ? entries
            .map((entry) =>
              (options.get(entry.instanceId as ProviderInstanceId) ?? []).find(
                (candidate) => candidate.slug === value.model,
              ),
            )
            .find((candidate) => candidate !== undefined)
        : undefined);
    return option === undefined ? value.model : getDisplayModelName(option);
  };
}

/**
 * The app's model picker over a factory model field. `null` means the field is left out, so the
 * fallback named by `emptyLabel` applies. A value this instance does not list stays shown as
 * written and is only replaced when another model is picked.
 */
export function FactoryModelPicker({
  environmentId,
  projectId,
  value,
  emptyLabel,
  resetLabel,
  ariaLabel,
  readOnly,
  inRow = false,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly value: FactoryModelValue | null;
  readonly emptyLabel: string;
  readonly resetLabel: string;
  readonly ariaLabel: string;
  readonly readOnly: boolean;
  /** In a settings row, whose title carries the reset (`FactoryModelReset`), not the control. */
  readonly inRow?: boolean;
  readonly onChange: (value: FactoryModelValue | null) => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  const set = value !== null && (value.instanceId !== "" || value.model !== "");
  const instanceId = (
    set ? value.instanceId : (entries[0]?.instanceId ?? "")
  ) as ProviderInstanceId;
  const model = set ? value.model : "";
  const modelOptions = getCustomModelOptionsByInstance(settings, providers, instanceId, model);
  const listed =
    set &&
    entries.some((entry) => entry.instanceId === instanceId) &&
    (modelOptions.get(instanceId) ?? []).some(
      (option) => option.slug === model && option.isUnavailable !== true,
    );
  const written = set ? [value.instanceId, value.model].filter(Boolean).join(" · ") : "";

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={modelOptions}
        isComposerOwned={false}
        disabled={readOnly}
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        triggerAriaLabel={ariaLabel}
        {...(!set ? { triggerLabel: emptyLabel } : listed ? {} : { triggerLabel: written })}
        onOpenProviderSetup={(setupInstanceId) =>
          void navigate({
            to: "/settings/providers",
            search: { environmentId, instanceId: setupInstanceId },
          })
        }
        onInstanceModelChange={(nextInstanceId, nextModel) =>
          onChange({ instanceId: nextInstanceId, model: nextModel })
        }
      />
      {set && !listed ? (
        <Badge variant="warning" size="sm" title={written}>
          {gt("Not available here")}
        </Badge>
      ) : null}
      {set && !readOnly && !inRow ? (
        <SettingResetButton
          ariaLabel={resetLabel}
          tooltip={gt("Back to: {choice}", { choice: emptyLabel })}
          onClick={() => onChange(null)}
        />
      ) : null}
    </div>
  );
}

/** The reset a settings row shows beside its title when its model is set. */
export function FactoryModelReset({
  value,
  emptyLabel,
  resetLabel,
  readOnly,
  onReset,
}: {
  readonly value: FactoryModelValue | null;
  readonly emptyLabel: string;
  readonly resetLabel: string;
  readonly readOnly: boolean;
  readonly onReset: () => void;
}) {
  const gt = useGT();
  const set = value !== null && (value.instanceId !== "" || value.model !== "");
  if (!set || readOnly) return null;
  return (
    <SettingResetButton
      ariaLabel={resetLabel}
      tooltip={gt("Back to: {choice}", { choice: emptyLabel })}
      onClick={onReset}
    />
  );
}
