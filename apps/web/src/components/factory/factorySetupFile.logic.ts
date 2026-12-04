import {
  type FactoryDefinitionFile,
  type FactoryKnowledgeExport,
  FactorySetupExport,
  type FactoryTool,
  type FactoryTools,
  type McpServerVariable,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeExport = Schema.decodeUnknownOption(Schema.fromJsonString(FactorySetupExport));

/** A tool with every key's value left out, so a setup file never carries a secret. */
const withoutKeyValues = (tool: FactoryTool): FactoryTool => {
  const blank = (variable: McpServerVariable): McpServerVariable =>
    variable.sensitive ? { name: variable.name, value: "", sensitive: true } : variable;
  const transport = tool.transport;
  return {
    ...tool,
    env: tool.env.map(blank),
    ...(transport === undefined
      ? {}
      : {
          transport:
            transport.type === "stdio"
              ? { ...transport, env: transport.env.map(blank) }
              : { ...transport, headers: transport.headers.map(blank) },
        }),
  };
};

/**
 * A whole setup as one file, in the app's own format rather than the repository layout, with
 * the project's Tool Room but none of its keys' values, and its knowledge (D55).
 */
export function factorySetupExportOf(
  files: ReadonlyArray<FactoryDefinitionFile>,
  tools?: FactoryTools,
  knowledge: ReadonlyArray<FactoryKnowledgeExport> = [],
): string {
  const exported: FactorySetupExport = {
    kind: "t3code-factory-setup",
    formatVersion: 1,
    files: files.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    ...(tools === undefined || Object.keys(tools).length === 0
      ? {}
      : {
          tools: Object.fromEntries(
            Object.entries(tools).map(([name, tool]) => [name, withoutKeyValues(tool)]),
          ),
        }),
    ...(knowledge.length === 0
      ? {}
      : { knowledge: knowledge.map((entry) => ({ topic: entry.topic, text: entry.text })) }),
  };
  return `${JSON.stringify(exported, null, 2)}\n`;
}

export function factorySetupExportFileName(projectTitle: string): string {
  const slug = projectTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${slug || "project"}-factory-setup.json`;
}

/** The files, Tool Room and knowledge of an exported setup, or null when the text is not one. */
export function readFactorySetupExport(text: string): {
  readonly files: ReadonlyArray<FactoryDefinitionFile>;
  readonly tools: FactoryTools | undefined;
  readonly knowledge: ReadonlyArray<FactoryKnowledgeExport>;
} | null {
  return Option.match(decodeExport(text), {
    onNone: () => null,
    onSome: (exported) => ({
      files: exported.files,
      knowledge: exported.knowledge ?? [],
      // Values are dropped again, should a hand-edited file carry one.
      tools:
        exported.tools === undefined
          ? undefined
          : Object.fromEntries(
              Object.entries(exported.tools).map(([name, tool]) => [name, withoutKeyValues(tool)]),
            ),
    }),
  });
}

export interface FactorySetupFileChange {
  readonly path: string;
  /** Null when the file is new in this version. */
  readonly before: string | null;
  /** Null when this version removed the file. */
  readonly after: string | null;
}

/** The files a version changed against the one before it, by path. */
export function factorySetupChanges(
  previous: ReadonlyArray<FactoryDefinitionFile>,
  files: ReadonlyArray<FactoryDefinitionFile>,
): ReadonlyArray<FactorySetupFileChange> {
  const before = new Map(previous.map((file) => [file.path, file.content]));
  const after = new Map(files.map((file) => [file.path, file.content]));
  return [...new Set([...before.keys(), ...after.keys()])].toSorted().flatMap((path) => {
    const was = before.get(path) ?? null;
    const now = after.get(path) ?? null;
    return was === now ? [] : [{ path, before: was, after: now }];
  });
}
