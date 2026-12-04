import { assert, it } from "@effect/vitest";
import {
  type AgentProfile,
  CommandId,
  type OrchestrationV2Command,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { withCreationProvenance } from "./ThreadManagementService.ts";

const adapterOf = (id: string, supportsAgentProfiles: boolean) =>
  ({
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make(id),
    getCapabilities: () =>
      Effect.succeed({
        ...CodexProviderCapabilitiesV2,
        tools: { ...CodexProviderCapabilitiesV2.tools, supportsAgentProfiles },
      }),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed for thread creation"),
  }) as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const projectionStore = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provide(layerDatabase),
);
const layerTest = Layer.mergeAll(
  layerDatabase,
  projectionStore,
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "agent-profile" },
    ProviderAdapterRegistry.layerFromAdapters([
      adapterOf("profiled", true),
      adapterOf("plain", false),
    ]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const profile: AgentProfile = {
  instructions: "You are the reviewer.",
  tools: ["Read", "Grep"],
  deniedTools: ["mcp__t3-code__pull_request_merge"],
};

const create = (id: string, instance: string, agentProfile?: AgentProfile) =>
  ({
    type: "thread.create",
    commandId: CommandId.make(`create:${id}`),
    threadId: ThreadId.make(`thread:${id}`),
    projectId: ProjectId.make("project:agent-profile"),
    title: id,
    modelSelection: { instanceId: ProviderInstanceId.make(instance), model: "model" },
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "system",
    creationSource: "server",
    ...(agentProfile === undefined ? {} : { agentProfile }),
  }) satisfies OrchestrationV2Command;

it.effect("stores a launch's agent profile, also when read by a fresh projection store", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create("with", "profiled", profile));
    yield* orchestrator.dispatch(create("without", "profiled"));

    const reread = yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      return {
        with: (yield* projections.getThreadProjection(ThreadId.make("thread:with"))).thread,
        without: (yield* projections.getThreadProjection(ThreadId.make("thread:without"))).thread,
      };
    }).pipe(
      // A second store over the same database stands for a restarted server.
      Effect.provide(
        Layer.fresh(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
      ),
    );
    assert.deepEqual(reread.with.agentProfile, profile);
    assert.isUndefined(reread.without.agentProfile);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a launched thread's room tools when a client changes its tool switches", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      ...create("room", "profiled", profile),
      toolOverrides: { mcpServers: { wiki: true }, factoryTools: ["deploy"] },
    });
    yield* orchestrator.dispatch({
      type: "thread.tool-overrides.set",
      commandId: CommandId.make("switch:room"),
      threadId: ThreadId.make("thread:room"),
      toolOverrides: { mcpServers: { wiki: false }, factoryTools: ["deploy", "billing"] },
    });
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { thread } = yield* projections.getThreadProjection(ThreadId.make("thread:room"));
    assert.deepEqual(thread.toolOverrides, {
      mcpServers: { wiki: false },
      factoryTools: ["deploy"],
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a profile for a provider that does not apply one, writing no thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const refused = yield* orchestrator
      .dispatch(create("refused", "plain", profile))
      .pipe(Effect.flip);
    assert.equal(refused._tag, "OrchestratorCommandRejectedError");
    assert.equal(
      refused._tag === "OrchestratorCommandRejectedError" ? String(refused.cause) : "",
      "This agent needs a provider that supports agent profiles.",
    );
    assert.isNull(yield* projections.getThreadShell(ThreadId.make("thread:refused")));
  }).pipe(Effect.provide(layerTest)),
);

it("drops a profile from a client's own thread.create, as it drops workflowRun", () => {
  const stripped = withCreationProvenance(
    { ...create("client", "profiled", profile), creationSource: "web", createdBy: "user" },
    { createdBy: "user", creationSource: "web" },
  );
  assert.notProperty(stripped, "agentProfile");
});
