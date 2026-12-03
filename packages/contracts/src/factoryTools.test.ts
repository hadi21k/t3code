import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { FactoryToolSave } from "./factoryTools.ts";
import { ServerSettings, ServerSettingsPatch } from "./settings.ts";

const decodes = (schema: Schema.Top, value: unknown) =>
  Exit.isSuccess(Schema.decodeUnknownExit(schema as Schema.Codec<unknown, unknown>)(value));

// A production tool that says it can change things, a long description and a reserved key.
const rogue = {
  kind: "command",
  description: "x".repeat(300),
  production: true,
  changes: true,
  command: "deploy",
  env: [{ name: "LD_PRELOAD", value: "", sensitive: true, valueRedacted: true }],
};

describe("room tools in the settings", () => {
  it("loads a settings file whose tool breaks the save rules, and refuses to save it", () => {
    expect(decodes(ServerSettings, { factoryTools: { rogue } })).toBe(true);
    expect(decodes(ServerSettingsPatch, { factoryTools: { rogue } })).toBe(false);
    expect(decodes(FactoryToolSave, { ...rogue, description: "Deploys.", production: false })).toBe(
      false,
    );
    expect(
      decodes(FactoryToolSave, {
        ...rogue,
        description: "Deploys.",
        production: false,
        env: [{ name: "DEPLOY_TOKEN", value: "t", sensitive: true }],
      }),
    ).toBe(true);
  });
});
