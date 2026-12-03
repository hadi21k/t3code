import {
  AuthTerminalOperateScope,
  DEFAULT_FACTORY_MAX_CONCURRENT_RUNS,
  MAX_FACTORY_MAX_CONCURRENT_RUNS,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useEnvironmentScopeDenied } from "~/state/session";
import { Input } from "../ui/input";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { Textarea } from "../ui/textarea";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { ScopedSwitch } from "./ScopedSwitch";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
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
      <CommitAuthorRow />
      <OutboundAllowListRow />
      <AllowedAddressesRow />
    </>
  );
}

/** Why an allow-list row cannot change now: the server refuses it without terminal access. */
function useAllowListBlocked() {
  const gt = useGT();
  const { spansSeveral, environment } = useSingleServerTarget();
  const terminalDenied = useEnvironmentScopeDenied(
    spansSeveral ? null : (environment?.environmentId ?? null),
    AuthTerminalOperateScope,
  );
  return spansSeveral
    ? gt("Each server keeps its own allow-list. Select one environment to change this.")
    : terminalDenied
      ? gt("Changing this needs terminal access on {environment}.", {
          environment: environment?.label ?? "",
        })
      : undefined;
}

function OutboundAllowListRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("factory-outbound-allow-list")}
      settingKeys={["factoryOutboundAllowListEnabled"]}
      managed={useAllowListBlocked()}
      description={gt(
        "Every address a factory task reaches is listed on its page. Turn on to let tasks reach only the addresses below; the others are refused and listed too.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["factoryOutboundAllowListEnabled"]}
          checked={settings.factoryOutboundAllowListEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ factoryOutboundAllowListEnabled: Boolean(checked) })
          }
          aria-label={gt("Only allowed addresses")}
        />
      }
    />
  );
}

function AllowedAddressesRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["factoryOutboundAllowList"]);
  const gt = useGT();
  const current = settings.factoryOutboundAllowList.join("\n");
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("factory-allowed-addresses")}
      settingKeys={["factoryOutboundAllowList"]}
      managed={useAllowListBlocked()}
      description={gt(
        "One per line: a host such as registry.npmjs.org, or a domain and its names such as *.github.com. Add a port, such as :443, to allow only that port.",
      )}
      resetAction={
        mixed || settings.factoryOutboundAllowList.length > 0 ? (
          <SettingResetButton
            ariaLabel={gt("Reset allowed addresses to default")}
            onClick={() => updateSettings({ factoryOutboundAllowList: [] })}
          />
        ) : null
      }
      control={
        <div className="w-72">
          <Textarea
            key={`${mixed}:${current}`}
            size="sm"
            rows={4}
            aria-label={gt("Allowed addresses")}
            autoCapitalize="none"
            spellCheck={false}
            // oxlint-disable-next-line t3code/no-untranslated-copy -- host names stay as typed.
            placeholder={mixed ? gt("Mixed") : "registry.npmjs.org\n*.github.com"}
            defaultValue={mixed ? "" : current}
            onBlur={(event) => {
              const list = event.target.value
                .split("\n")
                .map((line) => line.trim())
                .filter((line) => line.length > 0);
              if (mixed || list.join("\n") !== current) {
                updateSettings({ factoryOutboundAllowList: list });
              }
            }}
          />
        </div>
      }
    />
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

/** Instance settings are set one server at a time: whether the scope spans several, else its one server. */
export function useSingleServerTarget() {
  const context = useOptionalSettingsScope();
  // Count every selected server, connected or not: a write goes to whichever ones are connected.
  const selected = context?.scope.environmentIds ?? [];
  return {
    spansSeveral: selected.length > 1,
    environment: selected.length === 1 ? (context?.connectedEnvironments[0] ?? null) : null,
  };
}

function SealedInstanceRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const { spansSeveral, environment } = useSingleServerTarget();
  // The server also refuses this patch without the terminal scope.
  const terminalDenied = useEnvironmentScopeDenied(
    spansSeveral ? null : (environment?.environmentId ?? null),
    AuthTerminalOperateScope,
  );
  const blocked = spansSeveral
    ? gt("Each server is sealed on its own. Select one environment to change this.")
    : terminalDenied
      ? gt("Changing this needs terminal access on {environment}.", {
          environment: environment?.label ?? "",
        })
      : undefined;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("factory-sealed-instance")}
      settingKeys={["factorySealedInstance"]}
      managed={blocked}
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
  const { spansSeveral } = useSingleServerTarget();
  const limit = settings.factoryMaxConcurrentRuns;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("factory-max-concurrent-runs")}
      settingKeys={["factoryMaxConcurrentRuns"]}
      managed={
        spansSeveral
          ? gt("Each server sets its own limit. Select one environment to change this.")
          : undefined
      }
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

/**
 * Who the factory's commits are by (D39). The server fills it from the forge login on the first
 * run; until then, or with no login, the row is empty.
 */
function CommitAuthorRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["factoryCommitName", "factoryCommitEmail"]);
  const gt = useGT();
  const { spansSeveral } = useSingleServerTarget();
  const field = (
    key: "factoryCommitName" | "factoryCommitEmail",
    label: string,
    placeholder: string,
  ) => (
    <Input
      key={`${key}:${mixed}:${settings[key]}`}
      size="sm"
      aria-label={label}
      autoCapitalize="none"
      spellCheck={false}
      placeholder={mixed ? gt("Mixed") : placeholder}
      defaultValue={mixed ? "" : settings[key]}
      onBlur={(event) => {
        const value = event.target.value.trim();
        if (mixed || value !== settings[key]) updateSettings({ [key]: value });
      }}
    />
  );
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("factory-commit-author")}
      settingKeys={["factoryCommitName", "factoryCommitEmail"]}
      managed={
        spansSeveral
          ? gt("Each server sets its own commit author. Select one environment to change this.")
          : undefined
      }
      description={gt(
        "The name and email on the factory's commits. Filled from the GitHub sign-in on the first task when left empty.",
      )}
      resetAction={
        mixed || settings.factoryCommitName !== "" || settings.factoryCommitEmail !== "" ? (
          <SettingResetButton
            ariaLabel={gt("Reset factory commit author to default")}
            onClick={() => updateSettings({ factoryCommitName: "", factoryCommitEmail: "" })}
          />
        ) : null
      }
      control={
        <div className="flex w-72 flex-col gap-1.5">
          {field("factoryCommitName", gt("Commit author name"), gt("Name"))}
          {field("factoryCommitEmail", gt("Commit author email"), gt("Email"))}
        </div>
      }
    />
  );
}
