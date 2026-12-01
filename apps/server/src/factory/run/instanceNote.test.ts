import { describe, expect, it } from "vite-plus/test";

import { instanceNoteOf } from "./instanceNote.ts";

describe("instance note", () => {
  it("names Docker, its running services, the browser and the forge for a full-access stage", () => {
    const note = instanceNoteOf({
      docker: { version: "29.1.0" },
      services: [
        {
          name: "factory-postgres-5432",
          image: "postgres:17-alpine",
          ports: "0.0.0.0:5432->5432/tcp",
        },
      ],
      browser: "chromium",
      forge: "signed-in",
      runtimeMode: "full-access",
    });
    expect(note).toContain("full access");
    expect(note).toContain("merging a pull request");
    expect(note).toContain("Docker 29.1.0");
    expect(note).toContain("factory-postgres-5432 (postgres:17-alpine), 0.0.0.0:5432->5432/tcp");
    expect(note).toContain("Browser: chromium");
    expect(note).toContain("`gh` is signed in");
    expect(note).toContain("AGENTS.md, CLAUDE.md and `.claude/skills/`");
  });

  it("says plainly what is missing", () => {
    const note = instanceNoteOf({
      docker: null,
      services: [],
      browser: null,
      forge: "none",
      runtimeMode: "auto",
    });
    expect(note).toContain("auto permission mode");
    expect(note).toContain("Docker: not available");
    expect(note).toContain("Browser: none installed");
    expect(note).toContain("Forge: no login");
  });
});
