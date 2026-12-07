import { describe, expect, it } from "vite-plus/test";

import { checkFactoryDefinition, type FactoryFile } from "./FactoryDefinition.ts";

const encoder = new TextEncoder();
const VALID: Readonly<Record<string, string>> = {
  "factory.yaml": "format: 1\nworkflow: default\ncoordinator:\n  agent: coordinator\n",
  "workflows/default.yaml": [
    "start: spec",
    "stages:",
    "  spec:",
    "    kind: agent",
    "    title: Specification",
    "    agent: builder",
    "    optional: true",
    "    next: [build]",
    "  build:",
    "    kind: agent",
    "    title: Build",
    "    agent: builder",
    "    next: [checks]",
    "  checks:",
    "    kind: check",
    "    check: project",
    "    next: [pr, build]",
    "    onFail: build",
    "  pr:",
    "    kind: pr",
    "    next: [build]",
    "",
  ].join("\n"),
  "agents/builder.md": "---\ndescription: Builds the task.\nskills: [notes]\n---\n\nBuild it.\n",
  "agents/coordinator.md": "---\ndescription: Picks the next stage.\n---\n\nPick one.\n",
  "checks/project.yaml":
    "commands:\n  - name: tests\n    run: pnpm test\n    timeout: 20 minutes\n",
  "skills/notes/SKILL.md": "---\ndescription: Writes notes.\n---\n\nNotes.\n",
};

const filesOf = (files: Readonly<Record<string, string | null>>): ReadonlyArray<FactoryFile> =>
  Object.entries({ ...VALID, ...files }).flatMap(([path, content]) =>
    content === null ? [] : [{ path, bytes: encoder.encode(content) }],
  );
const workflowWith = (from: string, to: string) =>
  ({ "workflows/default.yaml": VALID["workflows/default.yaml"]!.replace(from, to) }) as const;

describe("checkFactoryDefinition", () => {
  it("passes a valid folder and hashes it the same twice", () => {
    const first = checkFactoryDefinition(filesOf({}));
    const second = checkFactoryDefinition(filesOf({}));
    expect(first.problems).toEqual([]);
    expect(first.valid).toBe(true);
    expect(first.hash).toBe(second.hash);
    expect(first.content?.stages.map((stage) => stage.title)).toEqual([
      "Specification",
      "Build",
      "checks",
      "pr",
    ]);
  });

  it("changes the hash when a skill file changes, and not for README.md", () => {
    const base = checkFactoryDefinition(filesOf({})).hash;
    expect(checkFactoryDefinition(filesOf({ "README.md": "notes" })).hash).toBe(base);
    expect(
      checkFactoryDefinition(
        filesOf({ "skills/notes/SKILL.md": "---\ndescription: Other.\n---\n" }),
      ).hash,
    ).not.toBe(base);
  });

  it.each([
    [
      "an unknown agent on a stage",
      workflowWith("title: Build\n    agent: builder", "title: Build\n    agent: ghost"),
      "unknown-agent",
      'The Build stage is run by the agent "ghost", but agents/ghost.md does not exist.',
    ],
    [
      "next naming an unknown stage",
      workflowWith("next: [checks]", "next: [deploy]"),
      "unknown-stage",
      'The Build stage sends work to a stage called "deploy", which doesn\'t exist.',
    ],
    [
      "no start stage",
      workflowWith("start: spec", "start: nowhere"),
      "unknown-stage",
      'The workflow starts at a stage called "nowhere", which doesn\'t exist.',
    ],
    [
      "a retry budget past its limit",
      workflowWith("onFail: build", "onFail: build\n    retries: 11"),
      "invalid-value",
      "In workflows/default.yaml, stages.checks.retries is 11; it should be a whole number from 0 to 10.",
    ],
    [
      "a run with no turn limit",
      workflowWith("start: spec", "start: spec\nlimits:\n  maxIterations: 0"),
      "invalid-value",
      "In workflows/default.yaml, limits.maxIterations is 0; it should be a whole number from 1 to 200.",
    ],
    [
      "a gate placed beside other stages",
      workflowWith(
        "next: [pr, build]",
        "next: [approve, build]\n  approve:\n    kind: gate\n    title: Approve\n    choices: [approve]\n    next: [pr]",
      ),
      "gate-bypass",
      "The checks stage names the gate Approve beside other stages, so work could go around the gate.",
    ],
    [
      "a gate offering request changes with nowhere to send them",
      workflowWith(
        "next: [pr, build]",
        "next: [approve]\n  approve:\n    kind: gate\n    title: Approve\n    next: [pr]",
      ),
      "gate-on-changes",
      "The gate Approve offers request changes, so it needs onChanges: the stage that revises the work.",
    ],
    [
      "a verifier that reads another stage's result",
      workflowWith(
        "agent: builder\n    optional: true",
        "agent: builder\n    verify: before\n    inputs: [build]\n    optional: true",
      ),
      "verifier-inputs",
      "The Specification stage is a verifier, which starts fresh with the task alone, so it reads no other stage's result.",
    ],
    [
      "an evidence rule asking for a kind of evidence the factory does not know",
      {
        "evidence.yaml": "rules:\n  - name: page\n    when: A page change\n    needs: [video]\n",
      },
      "invalid-value",
      'In evidence.yaml, rules[0].needs has "video", which should be one of recording, screenshot, trace, log, request, query, test-report, command-output, proof.',
    ],
    [
      "an unknown field",
      { "factory.yaml": `${VALID["factory.yaml"]}runs:\n  maxConcurrent: 1\n` },
      "unknown-field",
      'factory.yaml has a field "runs.maxConcurrent" the factory does not know.',
    ],
    [
      "a merge level past 3",
      { "factory.yaml": `${VALID["factory.yaml"]}merge:\n  level: 4\n` },
      "invalid-value",
      "In factory.yaml, merge.level is 4; it should be a whole number from 1 to 3.",
    ],
    [
      "a risk the factory may merge that is not a risk",
      { "factory.yaml": `${VALID["factory.yaml"]}merge:\n  level: 3\n  allowRisks: [tiny]\n` },
      "invalid-value",
      'In factory.yaml, merge.allowRisks has "tiny", which should be one of low, medium, high.',
    ],
    [
      "a field named like an Object member",
      { "factory.yaml": `${VALID["factory.yaml"]}constructor: x\n` },
      "unknown-field",
      'factory.yaml has a field "constructor" the factory does not know.',
    ],
    [
      "a next stage named like an Object member",
      workflowWith("next: [checks]", "next: [constructor]"),
      "unknown-stage",
      'The Build stage sends work to a stage called "constructor", which doesn\'t exist.',
    ],
    [
      "a tool with a scoped rule",
      { "agents/builder.md": '---\ndescription: B.\ntools: ["Bash(npm test *)"]\n---\n\nB.\n' },
      "invalid-value",
      'In agents/builder.md, tools has "Bash(npm test *)", which should be a bare tool name like Read or Bash, without a rule.',
    ],
    [
      "an agent naming an unknown skill",
      { "agents/builder.md": "---\ndescription: B.\nskills: [ghost]\n---\n\nB.\n" },
      "unknown-skill",
      'The agent builder uses the skill "ghost", but skills/ghost/ does not exist.',
    ],
    ...["Agent", "Task", "Skill"].map((tool): [string, Record<string, string>, string, string] => [
      `a tools list holding ${tool}`,
      { "agents/builder.md": `---\ndescription: B.\ntools: [Read, ${tool}]\n---\n\nB.\n` },
      "invalid-value",
      `In agents/builder.md, tools has "${tool}", which is added by the factory itself, so it may not be listed.`,
    ]),
    [
      "a skill folder with no SKILL.md",
      { "skills/notes/SKILL.md": null, "skills/notes/readme.txt": "x" },
      "skill-missing-file",
      "The skill folder notes has no SKILL.md.",
    ],
    [
      "a newer format",
      { "factory.yaml": VALID["factory.yaml"]!.replace("format: 1", "format: 2") },
      "newer-format",
      "factory.yaml uses format 2, made by a newer version of the factory. This server reads format 1.",
    ],
  ])("refuses %s, saying so in plain words", (_case, files, code, message) => {
    const result = checkFactoryDefinition(filesOf(files));
    expect(result.valid).toBe(false);
    expect(result.content).toBeNull();
    expect(result.problems).toContainEqual(
      expect.objectContaining({ severity: "error", code, message }),
    );
  });
});
