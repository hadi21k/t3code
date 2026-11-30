import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";
import type { EnvironmentPresentation } from "../../state/environments";

const laptopId = EnvironmentId.make("factory-laptop");
const serverId = EnvironmentId.make("factory-server");

const decodeServerConfig = Schema.decodeSync(ServerConfig);
const configFor = (environmentId: EnvironmentId, label: string) =>
  decodeServerConfig({
    environment: {
      environmentId,
      label,
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      orchestrationProtocolVersion: 2,
      capabilities: {},
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    },
    cwd: "/workspace",
    keybindingsConfigPath: "/workspace/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {},
  });

const configs = new Map([
  [laptopId, configFor(laptopId, "Laptop")],
  [serverId, configFor(serverId, "Server")],
]);
const presentation = (environmentId: EnvironmentId, label: string): EnvironmentPresentation => ({
  environmentId,
  label,
  displayUrl: "http://localhost:12345",
  relayManaged: false,
  entry: {
    target: new PrimaryConnectionTarget({
      environmentId,
      label,
      httpBaseUrl: "http://localhost:12345",
      wsBaseUrl: "ws://localhost:12345/ws",
    }),
    profile: Option.none(),
    enabled: true,
  },
  connection: { phase: "connected", error: null, traceId: null },
  refusedRouteIds: [],
  serverConfig: configs.get(environmentId)!,
});
const environments = [presentation(laptopId, "Laptop"), presentation(serverId, "Server")];
const terminalDenied = new Set<EnvironmentId>();

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments,
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => laptopId,
  usePrimaryEnvironment: () => environments[0]!,
  readEnvironment: (id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id)!,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([laptopId, serverId]),
  useEnvironmentScopeDenied: (id: EnvironmentId | null) => id !== null && terminalDenied.has(id),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useServerConfigs: () => configs,
}));

import { FactorySettingsRows } from "./FactorySettingsRows";
import { SettingsScopeProvider } from "./SettingsScopeContext";

const inert = (element: Element) => element.closest("[inert]") !== null;

it("sets the sealed flag and the run limit one server at a time", async () => {
  {
    await using screen = await render(
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <FactorySettingsRows />
      </SettingsScopeProvider>,
      { router: "/settings/labs" },
    );
    expect(inert(screen.getByRole("switch", { name: "Software Factory" }).element())).toBe(false);
    expect(inert(screen.getByRole("switch", { name: "This instance is sealed" }).element())).toBe(
      true,
    );
    expect(inert(screen.getByRole("textbox", { name: "Factory tasks at once" }).element())).toBe(
      true,
    );
  }

  await using screen = await render(
    <SettingsScopeProvider search={{ machine: serverId }} onChange={() => {}}>
      <FactorySettingsRows />
    </SettingsScopeProvider>,
    { router: "/settings/labs" },
  );
  expect(inert(screen.getByRole("switch", { name: "This instance is sealed" }).element())).toBe(
    false,
  );
  expect(inert(screen.getByRole("textbox", { name: "Factory tasks at once" }).element())).toBe(
    false,
  );
});

it("keeps the sealed flag read-only without terminal access on that server", async () => {
  terminalDenied.add(serverId);
  await using screen = await render(
    <SettingsScopeProvider search={{ machine: serverId }} onChange={() => {}}>
      <FactorySettingsRows />
    </SettingsScopeProvider>,
    { router: "/settings/labs" },
  );
  expect(inert(screen.getByRole("switch", { name: "This instance is sealed" }).element())).toBe(
    true,
  );
  expect(inert(screen.getByRole("switch", { name: "Software Factory" }).element())).toBe(false);
  terminalDenied.clear();
});
