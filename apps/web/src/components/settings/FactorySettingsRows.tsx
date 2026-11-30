import {
  DEFAULT_FACTORY_MAX_CONCURRENT_RUNS,
  MAX_FACTORY_MAX_CONCURRENT_RUNS,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

/** The Software Factory switch and the instance settings it runs under, in Labs. */
export function FactorySettingsRows() {
  return (
    <>
      <SoftwareFactoryRow />
      <SealedInstanceRow />
      <MaxConcurrentRunsRow />
    </>
  );
}

function SoftwareFactoryRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("software-factory")}
      settingKeys={["factoryEnabled"]}
      description={gt(
        "Let agents take tasks for this server's projects and work them through to a pull request. While off, the factory stays hidden and starts nothing.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["factoryEnabled"]}
          checked={settings.factoryEnabled}
          onCheckedChange={(checked) => updateSettings({ factoryEnabled: Boolean(checked) })}
          aria-label={gt("Software Factory")}
        />
      }
    />
  );
}

function SealedInstanceRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("factory-sealed-instance")}
      settingKeys={["factorySealedInstance"]}
      description={gt(
        "Turn on only when this server runs on a machine or in a container that holds nothing but its projects. Factory agents here may then use full access.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["factorySealedInstance"]}
          checked={settings.factorySealedInstance}
          onCheckedChange={(checked) => updateSettings({ factorySealedInstance: Boolean(checked) })}
          aria-label={gt("This instance is sealed")}
        />
      }
    />
  );
}

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

function MaxConcurrentRunsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["factoryMaxConcurrentRuns"]);
  const gt = useGT();
  const limit = settings.factoryMaxConcurrentRuns;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("factory-max-concurrent-runs")}
      settingKeys={["factoryMaxConcurrentRuns"]}
      description={gt(
        "How many factory tasks run at the same time on this server, across all its projects. Raise it to fit the machine's CPU and memory.",
      )}
      resetAction={
        mixed || limit !== DEFAULT_FACTORY_MAX_CONCURRENT_RUNS ? (
          <SettingResetButton
            ariaLabel={gt("Reset factory tasks at once to default")}
            onClick={() =>
              updateSettings({ factoryMaxConcurrentRuns: DEFAULT_FACTORY_MAX_CONCURRENT_RUNS })
            }
          />
        ) : null
      }
      control={
        <div className="w-24">
          <NumberField
            value={mixed ? null : limit}
            min={1}
            max={MAX_FACTORY_MAX_CONCURRENT_RUNS}
            format={NO_GROUPING}
            size="sm"
            onValueCommitted={(value) => {
              if (value === null || !Number.isInteger(value) || (!mixed && value === limit)) return;
              updateSettings({ factoryMaxConcurrentRuns: value });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={gt("Factory tasks at once")}
                placeholder={mixed ? gt("Mixed") : undefined}
                onKeyDown={commitNumberFieldOnEnter}
              />
            </NumberFieldGroup>
          </NumberField>
        </div>
      }
    />
  );
}
