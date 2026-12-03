import { describe, expect, it } from "vite-plus/test";

import { m as english } from "~/i18n/messages";

import { factoryProblemArea, factoryProblemText, setupVersionNumber } from "./factorySetup.logic";

describe("setup problems in words", () => {
  it("names the part and the field without a file or a key", () => {
    const problem = {
      code: "invalid-value",
      file: "workflows/default.yaml",
      path: "stages.build.timeout",
    };
    expect(factoryProblemArea(problem, english)).toBe("Workflow");
    expect(factoryProblemText(problem, english)).toBe(
      "Time limit has a value the factory can't use.",
    );
  });

  it("names a check's field through its list position", () => {
    expect(factoryProblemText({ code: "missing-field", path: "commands[2].run" }, english)).toBe(
      "Command is required.",
    );
    expect(factoryProblemArea({ file: "checks/project.yaml" }, english)).toBe("Checks");
  });

  it("blames a map field, not a name the owner chose inside it", () => {
    expect(
      factoryProblemText({ code: "invalid-value", path: "commands[0].env.run" }, english),
    ).toBe("Environment variables has a value the factory can't use.");
    expect(
      factoryProblemText({ code: "invalid-value", path: "commands[0].env.constructor" }, english),
    ).toBe("Environment variables has a value the factory can't use.");
  });

  it("numbers a setup by the first save that had it", () => {
    const entries = [6, 5, 4, 3, 2, 1].map((number) => ({
      number,
      version: { hash: { 6: "d", 5: "c", 4: "d", 3: "c", 2: "b", 1: "a" }[number] ?? "" },
    }));
    expect(setupVersionNumber(entries, { hash: "d" })).toBe(4);
    expect(setupVersionNumber(entries, { hash: "c" })).toBe(3);
    expect(setupVersionNumber(entries, { hash: "z" })).toBeNull();
  });

  it("never falls back to the server's sentence", () => {
    for (const code of ["unreachable-stage", "gate-bypass", "unknown-check", "something-new"]) {
      const text = factoryProblemText({ code }, english);
      expect(text).not.toMatch(/\.ya?ml|stages\.|commands\[|In /);
    }
  });
});
