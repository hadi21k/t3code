import { describe, expect, it } from "vite-plus/test";

import { candidatesOf, type StarterPrepared, starterBrief } from "./factoryStarterRun.ts";

const prepared: StarterPrepared = {
  folder: "/checkout",
  base: "main at 1a2b3c4",
  rootNames: [".github", "README.md", "go.mod"],
  texts: [
    ["go.mod", "module x\n\ngo 1.22\n"],
    ["README.md", "x".repeat(9000)],
  ],
  drafted: [
    {
      name: "go",
      run: "go vet ./... && go test ./...",
      timeout: "30 minutes",
      source: "From go.mod",
      tool: "go",
      image: "golang:1.22",
    },
  ],
  guides: ["README.md"],
  keepDraft: false,
  sealed: true,
  tools: ["node", "python3"],
  docker: true,
  model: { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
};

describe("the starter's drafting agent", () => {
  it("gets the files read, the draft so far and what the instance has", () => {
    const brief = starterBrief(prepared);
    expect(brief).toContain("## The repository at main at 1a2b3c4");
    expect(brief).toContain(
      "- go: `go vet ./... && go test ./...` (From go.mod; tool go, image golang:1.22)",
    );
    expect(brief).toContain("This instance has: node, python3.");
    expect(brief).toContain("[... cut at 6000 characters]");
    expect(brief).toContain("never one that deploys, publishes, pushes");
  });

  it("keeps only checks that fit the setup's format", () => {
    expect(
      candidatesOf({
        checks: [
          {
            name: "test",
            run: " go test ./... ",
            source: "From go.mod",
            tool: "go",
            image: "golang:1.22",
            timeout: "10 minutes",
          },
          { name: "test", run: "go vet ./...", source: "again", tool: "go", image: null },
          { name: "Bad Name", run: "make", source: "x", tool: null, image: null },
          { name: "empty", run: "  ", source: "x", tool: null, image: null },
          {
            name: "odd-image",
            run: "make test",
            source: "",
            tool: "make",
            image: "golang:1.22; rm -rf /",
            timeout: "soon",
          },
        ],
        context: [],
        summary: "",
      }),
    ).toEqual([
      {
        name: "test",
        run: "go test ./...",
        timeout: "10 minutes",
        source: "From go.mod",
        tool: "go",
        image: "golang:1.22",
      },
      {
        name: "odd-image",
        run: "make test",
        timeout: "30 minutes",
        source: "Drafted from the project's files",
        tool: "make",
        image: null,
      },
    ]);
  });
});
