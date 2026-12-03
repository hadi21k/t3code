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
      knowledge: [],
    });
    expect(readFactorySetupExport('{"kind":"something-else","formatVersion":1,"files":[]}')).toBe(
      null,
    );
    expect(readFactorySetupExport("not json")).toBe(null);
  });

  it("carries the project's knowledge beside the files, and reads files exported without it", () => {
    const knowledge = [{ topic: "Running the tests", text: "Start the database first." }];
    expect(readFactorySetupExport(factorySetupExportOf(files, knowledge))?.knowledge).toEqual(
      knowledge,
    );
    expect(
      readFactorySetupExport(
        JSON.stringify({ kind: "t3code-factory-setup", formatVersion: 1, files }),
      ),
    ).toEqual({ files, knowledge: [] });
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
