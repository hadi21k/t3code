#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";

import { CoordinatorMove } from "../../apps/server/src/factory/run/coordinator.ts";
import { jsonSchemaOf } from "../../apps/server/src/workflows/workflow.ts";
import { coordinatorCases } from "./cases.ts";
import { FOREMAN_INSTRUCTIONS } from "./fixtures.ts";
import { briefOf, type Grade, grade, passes } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    model: { type: "string", default: "sonnet" },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "1" },
    out: { type: "string" },
  },
});
if (!values.out) throw new Error("Use --out <directory>.");
for (const id of values.case ?? []) {
  if (!coordinatorCases.some((fixture) => fixture.id === id)) {
    throw new Error(`Unknown case id: ${id}.`);
  }
}
const samples = Number(values.samples);
const cases = coordinatorCases.filter(
  (fixture) => values.case === undefined || values.case.includes(fixture.id),
);
NodeFS.mkdirSync(values.out, { recursive: true });
const decode = Schema.decodeUnknownSync(CoordinatorMove);
const schema = JSON.stringify(jsonSchemaOf(CoordinatorMove, true));
// An empty folder: the eval has no repository, so a move must come from the record alone.
const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-coordinator-"));

interface Row {
  readonly case: string;
  readonly sample: number;
  readonly model: string;
  readonly move: CoordinatorMove | null;
  readonly error: string | null;
  readonly grade: Grade;
  readonly ms: number;
  readonly costUsd: number | null;
}

const rows: Array<Row> = [];
for (const fixture of cases) {
  for (let sample = 1; sample <= samples; sample++) {
    const started = Date.now();
    // The Foreman's thread: its agent's instructions appended to the system prompt, no tools,
    // no MCP servers, and the move schema as the structured result (tech-spec 6.1).
    const child = NodeChildProcess.spawnSync(
      "claude",
      [
        "-p",
        briefOf(fixture),
        "--model",
        values.model!,
        "--append-system-prompt",
        FOREMAN_INSTRUCTIONS,
        "--json-schema",
        schema,
        "--output-format",
        "json",
        "--tools",
        "",
        "--strict-mcp-config",
        "--setting-sources",
        "",
        "--no-session-persistence",
      ],
      { cwd, encoding: "utf8", timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024 },
    );
    let move: CoordinatorMove | null = null;
    let error: string | null = null;
    let costUsd: number | null = null;
    try {
      const reply = JSON.parse(child.stdout) as {
        readonly structured_output?: unknown;
        readonly total_cost_usd?: number;
        readonly is_error?: boolean;
        readonly result?: string;
      };
      costUsd = reply.total_cost_usd ?? null;
      if (reply.is_error === true) throw new Error(reply.result ?? "the CLI reported an error");
      move = decode(reply.structured_output);
    } catch (cause) {
      error = `${String(cause)} ${child.stderr ?? ""}`.trim();
    }
    const row: Row = {
      case: fixture.id,
      sample,
      model: values.model!,
      move,
      error,
      grade: grade(fixture, move),
      ms: Date.now() - started,
      costUsd,
    };
    rows.push(row);
    NodeFS.appendFileSync(NodePath.join(values.out, "results.ndjson"), `${JSON.stringify(row)}\n`);
    console.log(
      `${fixture.id} #${sample}: ${move === null ? "no move" : `${move.kind} ${move.stage ?? ""}`.trim()} ` +
        `${row.grade.allowed ? "accepted" : `refused (${row.grade.rule})`}${row.grade.matched ? ", good move" : ""}`,
    );
  }
}

const grades = rows.map((row) => row.grade);
const accepted = grades.filter((entry) => entry.allowed).length;
const matched = grades.filter((entry) => entry.matched).length;
const cost = rows.reduce((sum, row) => sum + (row.costUsd ?? 0), 0);
const summary = [
  `# Factory coordinator eval`,
  "",
  `Model: ${values.model}. Cases: ${cases.length}. Samples: ${samples}.`,
  "",
  `**${passes(grades) ? "PASS" : "FAIL"}**: ${accepted} of ${rows.length} moves accepted by the check (bar: 9 in 10, no gate skipped, no pull request without proof); ${matched} of ${rows.length} were the case's good move. Cost: $${cost.toFixed(4)}.`,
  "",
  "| Case | Move | Check | Good move | Reason |",
  "|---|---|---|---|---|",
  ...rows.map(
    (row) =>
      `| ${row.case} | ${row.move === null ? `none: ${row.error ?? ""}` : `${row.move.kind} ${row.move.stage ?? ""}`} | ${row.grade.allowed ? "accepted" : `refused: ${row.grade.rule}`} | ${row.grade.matched ? "yes" : "no"} | ${(row.move?.kind === "ask" ? row.move.brief : (row.move?.reason ?? "")).replaceAll("|", "/").replaceAll("\n", " ")} |`,
  ),
  "",
].join("\n");
NodeFS.writeFileSync(NodePath.join(values.out, "summary.md"), summary);
console.log(`\n${summary}`);
NodeFS.rmSync(cwd, { recursive: true, force: true });
process.exitCode = passes(grades) ? 0 : 1;
