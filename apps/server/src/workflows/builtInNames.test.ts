import { describe, expect, it } from "vite-plus/test";

import type { WorkflowDefinition } from "./workflow.ts";
import { BUILT_IN, definitionProblems } from "./WorkflowRuntime.ts";

const definition = (name: string, version: number) =>
  ({ name, version }) as unknown as WorkflowDefinition;

describe("built-in workflow names", () => {
  it("holds back a file that uses a built-in's name at any version, never the built-in", () => {
    const problems = definitionProblems(
      [
        { name: BUILT_IN, definitions: [definition("factory-task", 4)] },
        { name: "mine.ts", definitions: [definition("factory-task", 5)] },
        { name: "other.ts", definitions: [definition("greet", 1)] },
      ],
      [],
    );
    expect(problems).toEqual([
      {
        problem: {
          message:
            "mine.ts defines factory-task, a workflow built into this server. Give it another name.",
        },
        files: [BUILT_IN, "mine.ts"],
        clash: true,
      },
    ]);
  });
});
