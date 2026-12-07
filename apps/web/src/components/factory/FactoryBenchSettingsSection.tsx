import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useGT } from "gt-react";

import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { useSettingsScope } from "~/components/settings/SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "~/components/settings/useScopedSettings";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Switch } from "~/components/ui/switch";
import { useEnvironmentsWithScope } from "~/state/session";

import { CapInput } from "./FactoryBenchCapInput";

/**
 * Benchmarks' nightly sample and usage caps (D44) in Settings > Factory: set once for every
 * project, which one project may override (D57).
 */
export function FactoryBenchSettingsSection() {
  const gt = useGT();
  const { scope, connectedEnvironments } = useSettingsScope();
  const searchableSetting = useSearchableSetting();
  // The nightly sample starts agents by itself: the server asks for operate access to change it.
  const operators = useEnvironmentsWithScope(connectedEnvironments, AuthOrchestrationOperateScope);
  const managed = connectedEnvironments.every((target) => operators.has(target.environmentId))
    ? undefined
    : gt("Changing this needs permission to run agents on every selected environment.");
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const settings = useScopedSettings((current) => ({
    nightly: current.factoryBenchNightly,
    nightCapUsd: current.factoryBenchNightCapUsd,
    capUsd: current.factoryBenchCapUsd,
  }));
  const update = useUpdateScopedSettings();
  const mixedNightly = useScopedSettingsMixed(["factoryBenchNightly"]);
  const mixedNightCap = useScopedSettingsMixed(["factoryBenchNightCapUsd"]);
  const mixedCap = useScopedSettingsMixed(["factoryBenchCapUsd"]);
  return (
    <SettingsSection id="benchmarks" title={gt("Benchmarks")}>
      <SettingsRow
        serverScoped
        settingKeys={["factoryBenchNightly"]}
        {...searchableSetting("factory-bench-nightly")}
        managed={managed}
        mixed={mixedNightly}
        description={
          isProjectScope
            ? gt(
                "Each night, this project's three newest finished tasks run again under production, so a change in how well it does shows up.",
              )
            : gt(
                "Each night, a project's three newest finished tasks run again under production, so a change in how well it does shows up. Projects can override it.",
              )
        }
        resetAction={
          !isProjectScope && settings.nightly ? (
            <SettingResetButton
              ariaLabel={gt("Reset the nightly sample to default")}
              tooltip={gt("Reset to off")}
              onClick={() => update({ factoryBenchNightly: false })}
            />
          ) : null
        }
        control={
          <Switch
            aria-label={gt("Run a nightly sample")}
            mixed={mixedNightly}
            checked={mixedNightly ? false : settings.nightly}
            onCheckedChange={(on) => update({ factoryBenchNightly: on })}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["factoryBenchNightCapUsd"]}
        {...searchableSetting("factory-bench-night-cap")}
        managed={managed}
        mixed={mixedNightCap}
        description={
          isProjectScope
            ? gt(
                "This project's nightly sample stops once it has spent this much. Empty means no cap.",
              )
            : gt(
                "A project's nightly sample stops once it has spent this much in a night. Empty means no cap. Projects can override it.",
              )
        }
        resetAction={
          !isProjectScope && settings.nightCapUsd !== null ? (
            <SettingResetButton
              ariaLabel={gt("Reset the cap per night to default")}
              tooltip={gt("Reset to no cap")}
              onClick={() => update({ factoryBenchNightCapUsd: null })}
            />
          ) : null
        }
        control={
          <CapInput
            key={mixedNightCap ? "mixed" : String(settings.nightCapUsd)}
            mixed={mixedNightCap}
            value={mixedNightCap ? null : settings.nightCapUsd}
            disabled={false}
            ariaLabel={gt("Cap per night")}
            onCommit={(value) => update({ factoryBenchNightCapUsd: value })}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["factoryBenchCapUsd"]}
        {...searchableSetting("factory-bench-cap")}
        managed={managed}
        mixed={mixedCap}
        description={
          isProjectScope
            ? gt(
                "The most one of this project's benchmarks may spend. A benchmark started with a lower cap stops at its own.",
              )
            : gt(
                "The most any one benchmark may spend. A benchmark started with a lower cap stops at its own. Projects can override it.",
              )
        }
        resetAction={
          !isProjectScope && settings.capUsd !== null ? (
            <SettingResetButton
              ariaLabel={gt("Reset the cap per benchmark to default")}
              tooltip={gt("Reset to no cap")}
              onClick={() => update({ factoryBenchCapUsd: null })}
            />
          ) : null
        }
        control={
          <CapInput
            key={mixedCap ? "mixed" : String(settings.capUsd)}
            mixed={mixedCap}
            value={mixedCap ? null : settings.capUsd}
            disabled={false}
            ariaLabel={gt("Cap per benchmark")}
            onCommit={(value) => update({ factoryBenchCapUsd: value })}
          />
        }
      />
    </SettingsSection>
  );
}
