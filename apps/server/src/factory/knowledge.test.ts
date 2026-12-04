import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { MAX_FACTORY_KNOWLEDGE, ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as FactoryStore from "./FactoryStore.ts";
import {
  cleanEntries,
  KNOWLEDGE_FULL_BUDGET,
  knowledgeBriefOf,
  type KnowledgeEntry,
  topicKeyOf,
} from "./knowledge.ts";

const entry = (index: number, text: string, updatedAt = "2026-01-01T00:00:00.000Z") =>
  ({
    id: `e${index}`,
    topic: `Topic ${index}`,
    text,
    source: { kind: "agent", task: "SF-1", stage: "Build" },
    updatedAt,
    uses: 0,
  }) satisfies KnowledgeEntry;

describe("knowledge helpers", () => {
  it("treats topics that differ in case, spacing or punctuation as one", () => {
    assert.strictEqual(topicKeyOf("Running the tests:"), topicKeyOf("running  the TESTS"));
    assert.deepStrictEqual(
      cleanEntries([
        { topic: " Tests ", text: "first" },
        { topic: "tests", text: "second" },
        { topic: "  ", text: "no topic" },
        { topic: "Empty", text: "   " },
      ]),
      [{ topic: "tests", text: "second" }],
    );
  });

  it("gives no section to a project with no knowledge", () => {
    assert.isNull(knowledgeBriefOf([]));
  });

  it("shortens entries past the budget and names the oldest by topic, never leaving one out", () => {
    const long = "x".repeat(550);
    const entries = Array.from({ length: 60 }, (_, index) =>
      entry(index, long, `2026-01-01T00:00:${String(59 - index).padStart(2, "0")}.000Z`),
    );
    const brief = knowledgeBriefOf(entries) ?? "";
    // Newest first in full, within the budget.
    assert.include(brief, `- Topic 0 (from SF-1, Build): ${long}`);
    assert.isBelow(brief.indexOf("Older entries"), KNOWLEDGE_FULL_BUDGET + 400);
    assert.include(brief, "Older entries, shortened to keep this brief small");
    assert.include(brief, "Oldest entries, by topic only");
    for (let index = 0; index < 60; index++) assert.include(brief, `Topic ${index}`);
  });
});

const withStore = <A, E>(
  body: Effect.Effect<A, E, FactoryStore.FactoryStore | SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "factory-knowledge-" });
    const layer = FactoryStore.layer.pipe(
      Layer.provideMerge(NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") })),
    );
    return yield* Effect.provide(
      Effect.gen(function* () {
        const store = yield* FactoryStore.FactoryStore;
        const sql = yield* SqlClient.SqlClient;
        yield* store.ready;
        const at = "2026-01-01T00:00:00.000Z";
        for (const id of ["project-a", "project-b"])
          yield* sql`INSERT INTO factory_projects (project_id, task_prefix, created_at, updated_at) VALUES (${id}, 'SF', ${at}, ${at})`;
        return yield* body;
      }),
      layer,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("a starter's draft state", () => {
  const a = ProjectId.make("project-a");

  it.effect("stays with its own run: an earlier run's end leaves a newer draft alone", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* FactoryStore.FactoryStore;
        const stateOf = Effect.map(store.starter(a), (row) =>
          row._tag === "Some" ? [row.value.state, row.value.runId] : null,
        );
        assert.isTrue(yield* store.startStarter(a));
        // Run A fails before it could record itself: its end still closes its draft.
        yield* store.setStarter(a, "run-a", {
          kind: "ended",
          state: "failed",
          reason: "no commit",
        });
        assert.deepStrictEqual(yield* stateOf, ["failed", "run-a"]);
        assert.isTrue(yield* store.startStarter(a));
        yield* store.setStarter(a, "run-b", { kind: "run" });
        yield* store.setStarter(a, "run-a", { kind: "ended", state: "done", reason: null });
        assert.deepStrictEqual(yield* stateOf, ["drafting", "run-b"]);
        assert.isFalse(yield* store.startStarter(a));
        yield* store.setStarter(a, "run-b", { kind: "ended", state: "done", reason: null });
        assert.deepStrictEqual(yield* stateOf, ["done", "run-b"]);
      }),
    ),
  );
});

describe("knowledge store", () => {
  const a = ProjectId.make("project-a");
  const b = ProjectId.make("project-b");
  const agent = { kind: "agent", task: "SF-1", stage: "Build" } as const;

  it.effect("merges by topic, corrects in place and keeps each project's entries its own", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* FactoryStore.FactoryStore;
        yield* store.saveKnowledge({
          projectId: a,
          entries: [{ topic: "Tests", text: "Run make test." }],
          source: agent,
        });
        yield* store.saveKnowledge({
          projectId: a,
          entries: [{ topic: "tests!", text: "Run make check; make test is gone." }],
          source: { kind: "agent", task: "SF-2", stage: "Fixer" },
        });
        const kept = yield* store.knowledge(a);
        assert.deepStrictEqual(
          kept.map((row) => [row.topic, row.text, row.source]),
          [
            [
              "tests!",
              "Run make check; make test is gone.",
              { kind: "agent", task: "SF-2", stage: "Fixer" },
            ],
          ],
        );
        assert.deepStrictEqual(yield* store.knowledge(b), []);
        assert.deepStrictEqual(yield* store.receiveKnowledge(b), []);
        // The owner renames an entry onto another's topic: the two become one.
        yield* store.saveKnowledge({
          projectId: a,
          entries: [{ topic: "Logs", text: "Logs are in var/log." }],
          source: agent,
        });
        const logs = (yield* store.knowledge(a)).find((row) => row.topic === "Logs")!;
        yield* store.saveKnowledge({
          projectId: a,
          entries: [{ id: logs.id, topic: "Tests", text: "Logs and tests: see the guide." }],
          source: { kind: "owner" },
        });
        const merged = yield* store.knowledge(a);
        assert.deepStrictEqual(
          merged.map((row) => [row.id, row.topic, row.source.kind]),
          [[logs.id, "Tests", "owner"]],
        );
        yield* store.receiveKnowledge(a);
        assert.strictEqual((yield* store.knowledge(a))[0]?.uses, 1);
        yield* store.removeKnowledge(a, logs.id);
        assert.deepStrictEqual(yield* store.knowledge(a), []);
        // An edit saved after its entry was removed elsewhere keeps the other entry on that topic.
        yield* store.saveKnowledge({
          projectId: a,
          entries: [{ topic: "Ports", text: "The app listens on 8080." }],
          source: agent,
        });
        yield* store.saveKnowledge({
          projectId: a,
          entries: [{ id: logs.id, topic: "Ports", text: "The app listens on 9090." }],
          source: { kind: "owner" },
        });
        assert.deepStrictEqual(
          (yield* store.knowledge(a)).map((row) => [row.topic, row.text]),
          [["Ports", "The app listens on 9090."]],
        );
      }),
    ),
  );

  it.effect(
    "past the limit the entries confirmed longest ago go, and their topics are returned",
    () =>
      withStore(
        Effect.gen(function* () {
          const store = yield* FactoryStore.FactoryStore;
          const entries = Array.from({ length: MAX_FACTORY_KNOWLEDGE }, (_, index) => ({
            topic: `Topic ${index}`,
            text: "text",
          }));
          assert.deepStrictEqual(
            (yield* store.saveKnowledge({ projectId: a, entries, source: agent })).removed,
            [],
          );
          const sql = yield* SqlClient.SqlClient;
          // The most used entry, confirmed before the others (the test clock starts in 1970): age decides.
          yield* sql`UPDATE factory_knowledge SET updated_at = '1969-01-01T00:00:00.000Z', uses = 50 WHERE topic = 'Topic 0'`;
          const { removed } = yield* store.saveKnowledge({
            projectId: a,
            entries: [{ topic: "One more", text: "text" }],
            source: agent,
          });
          assert.deepStrictEqual(removed, ["Topic 0"]);
          assert.strictEqual((yield* store.knowledge(a)).length, MAX_FACTORY_KNOWLEDGE);
        }),
      ),
  );
});
