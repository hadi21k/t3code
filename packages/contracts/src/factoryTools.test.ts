import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { factoryToolProblem, FactoryTool } from "./factoryTools.ts";
import { ServerSettings } from "./settings.ts";

const decodeTool = Schema.decodeUnknownSync(FactoryTool);
const decodeSettings = Schema.decodeUnknownExit(ServerSettings);
const loads = (value: unknown) => Exit.isSuccess(decodeSettings(value));

// A production tool that says it can change things, a long description and a reserved key.
const rogue = {
  kind: "command",
  description: "x".repeat(300),
  production: true,
  changes: true,
  command: "deploy",
  env: [{ name: "LD_PRELOAD", value: "", sensitive: true, valueRedacted: true }],
};

describe("a project's room tools in the settings", () => {
  it("loads a settings file whose tool breaks a rule, and names the rule", () => {
    expect(loads({ projectSettingsOverrides: { "project-a": { factoryTools: { rogue } } } })).toBe(
      true,
    );
    expect(factoryToolProblem(decodeTool(rogue))).toContain("at most 200 characters");
    expect(
      factoryToolProblem(decodeTool({ ...rogue, description: "Deploys.", production: false })),
    ).toContain("none the agent's own process uses");
    expect(
      factoryToolProblem(
        decodeTool({ ...rogue, description: "Deploys.", production: false, env: [] }),
      ),
    ).toContain("needs a secret key");
    expect(
      factoryToolProblem(
        decodeTool({
          ...rogue,
          description: "Deploys.",
          production: false,
          env: [{ name: "DEPLOY_TOKEN", value: "t", sensitive: true }],
        }),
      ),
    ).toBeNull();
    expect(factoryToolProblem(decodeTool({ kind: "mcp", description: "Wiki." }))).toContain(
      "needs its server",
    );
  });
});
