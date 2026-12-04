import { describe, expect, it } from "vite-plus/test";

import { factoryModelName } from "./factoryModelName.ts";

describe("factoryModelName", () => {
  it("turns a Claude model id into its name", () => {
    expect(factoryModelName("claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(factoryModelName("claude-sonnet-4-6")).toBe("Claude Sonnet 4.6");
    expect(factoryModelName("claude-haiku-5")).toBe("Claude Haiku 5");
  });

  it("drops a date suffix", () => {
    expect(factoryModelName("claude-opus-4-1-20250805")).toBe("Claude Opus 4.1");
  });

  it("keeps an id it does not know as written", () => {
    expect(factoryModelName("gpt-5-codex")).toBe("gpt-5-codex");
    expect(factoryModelName("claude-")).toBe("claude-");
    expect(factoryModelName("")).toBe("");
  });
});
