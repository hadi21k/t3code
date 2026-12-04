import { describe, expect, it } from "vite-plus/test";

import {
  factorySetupChanges,
  factorySetupExportOf,
  readFactorySetupExport,
} from "./factorySetupFile.logic";

const files = [
  { path: "workflows/default.yaml", content: "start: build\n" },
  { path: "agents/builder.md", content: "---\ndescription: Builds.\n---\n" },
];

describe("factory setup file", () => {
  it("reads back exactly the files it exported, and nothing else", () => {
    expect(readFactorySetupExport(factorySetupExportOf(files))).toEqual({
      files: [files[1], files[0]],
      tools: undefined,
      knowledge: [],
    });
    expect(readFactorySetupExport('{"kind":"something-else","formatVersion":1,"files":[]}')).toBe(
      null,
    );
    expect(readFactorySetupExport("not json")).toBe(null);
  });

  it("carries the project's knowledge beside the files and tools, and reads files exported without it", () => {
    const knowledge = [{ topic: "Running the tests", text: "Start the database first." }];
    expect(
      readFactorySetupExport(factorySetupExportOf(files, undefined, knowledge))?.knowledge,
    ).toEqual(knowledge);
    expect(
      readFactorySetupExport(
        JSON.stringify({ kind: "t3code-factory-setup", formatVersion: 1, files }),
      ),
    ).toEqual({ files, tools: undefined, knowledge: [] });
  });

  it("carries the project's Tool Room without any key's value", () => {
    const tools = {
      tracker: {
        kind: "mcp" as const,
        description: "Creates tickets.",
        changes: true,
        production: false,
        systems: [],
        grantedTo: ["builder"],
        transport: {
          type: "http" as const,
          url: "https://tracker.example.test/mcp",
          headers: [
            { name: "Authorization", value: "Bearer typed-secret", sensitive: true },
            { name: "X-Team", value: "core", sensitive: false },
          ],
        },
        env: [],
      },
    };
    const text = factorySetupExportOf(files, tools);
    expect(text).not.toContain("typed-secret");
    expect(readFactorySetupExport(text)?.tools?.tracker?.transport).toEqual({
      type: "http",
      url: "https://tracker.example.test/mcp",
      headers: [
        { name: "Authorization", value: "", sensitive: true },
        { name: "X-Team", value: "core", sensitive: false },
      ],
    });
  });

  it("lists the files a version added, changed and removed", () => {
    expect(
      factorySetupChanges(files, [
        { path: "agents/builder.md", content: "---\ndescription: Builds well.\n---\n" },
        { path: "checks/project.yaml", content: "commands: []\n" },
      ]),
    ).toEqual([
      {
        path: "agents/builder.md",
        before: "---\ndescription: Builds.\n---\n",
        after: "---\ndescription: Builds well.\n---\n",
      },
      { path: "checks/project.yaml", before: null, after: "commands: []\n" },
      { path: "workflows/default.yaml", before: "start: build\n", after: null },
    ]);
  });
});
