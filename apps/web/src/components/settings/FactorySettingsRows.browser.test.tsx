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
const environments: EnvironmentPresentation[] = [];
const terminalDenied = new Set<EnvironmentId>();

/** Resets the state the mocks read: both servers connected, terminal access everywhere. */
function setup(options: { readonly serverPhase?: "connected" | "offline" } = {}) {
  const server = presentation(serverId, "Server");
  environments.splice(0, environments.length, presentation(laptopId, "Laptop"), {
    ...server,
    connection: { ...server.connection, phase: options.serverPhase ?? "connected" },
  });
  terminalDenied.clear();
}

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

const renderRows = (search: { readonly machine?: EnvironmentId }) =>
  render(
    <SettingsScopeProvider search={search} onChange={() => {}}>
      <FactorySettingsRows />
    </SettingsScopeProvider>,
    { router: "/settings/labs" },
  );

/** Waits until each named control is, or is not, inside an inert wrapper. */
async function expectInert(
  screen: Awaited<ReturnType<typeof renderRows>>,
  expected: Readonly<Record<string, boolean>>,
) {
  await vi.waitFor(() => {
    for (const [name, isInert] of Object.entries(expected)) {
      const control =
        name === "Factory tasks at once"
          ? screen.getByRole("textbox", { name })
          : screen.getByRole("switch", { name });
      expect(control.element().closest("[inert]") !== null, name).toBe(isInert);
    }
  });
}

it("sets the sealed flag and the run limit one server at a time", async () => {
  setup();
  {
    await using screen = await renderRows({});
    await expectInert(screen, {
      "Software Factory": false,
      "This instance is sealed": true,
      "Factory tasks at once": true,
    });
  }
  await using screen = await renderRows({ machine: serverId });
  await expectInert(screen, { "This instance is sealed": false, "Factory tasks at once": false });
});

it("counts a disconnected server when all servers are selected", async () => {
  setup({ serverPhase: "offline" });
  await using screen = await renderRows({});
  await expectInert(screen, { "This instance is sealed": true, "Factory tasks at once": true });
});

it("keeps the sealed flag read-only without terminal access on that server", async () => {
  setup();
  terminalDenied.add(serverId);
  await using screen = await renderRows({ machine: serverId });
  await expectInert(screen, { "This instance is sealed": true, "Software Factory": false });
});
