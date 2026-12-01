import * as Effect from "effect/Effect";

import type { ProcessRunner } from "../../processRunner.ts";

/** What this instance offers a stage, read when the stage starts (D37). */
export interface InstanceOffer {
  readonly docker: { readonly version: string } | null;
  /** Containers running in the instance's Docker engine, as `docker ps` names them. */
  readonly services: ReadonlyArray<{
    readonly name: string;
    readonly image: string;
    readonly ports: string;
  }>;
  readonly browser: string | null;
  readonly forge: "signed-in" | "factory-only" | "none";
  readonly runtimeMode: string;
}

/** The note a stage's brief starts with, so the agent knows what it can use without asking. */
export function instanceNoteOf(facts: InstanceOffer): string {
  const lines = [
    facts.runtimeMode === "full-access"
      ? "- You run with full access in the instance's own container: install what you need, run any command. The only thing refused is merging a pull request or pushing to a main branch."
      : `- You run in the ${facts.runtimeMode} permission mode.`,
    facts.docker === null
      ? "- Docker: not available on this instance."
      : `- Docker ${facts.docker.version}: \`docker\` and \`docker compose\` work. A port a container publishes answers on localhost. Start a service a test needs (a database, a queue) here rather than asking for one.`,
    facts.services.length === 0
      ? "- Services running in Docker: none."
      : [
          "- Services running in Docker:",
          ...facts.services.map(
            (service) =>
              `  - ${service.name} (${service.image})${service.ports.length === 0 ? "" : `, ${service.ports}`}`,
          ),
        ].join("\n"),
    facts.browser === null
      ? "- Browser: none installed."
      : `- Browser: ${facts.browser}, for checking pages headless (Playwright works).`,
    facts.forge === "signed-in"
      ? "- Forge: `gh` is signed in. Read issues, pull requests and CI logs with it; the factory itself pushes and opens the pull request."
      : facts.forge === "factory-only"
        ? "- Forge: the factory opens the pull request itself; this instance has no forge login for agents."
        : "- Forge: no login on this instance.",
    "- The repository's own AGENTS.md, CLAUDE.md and `.claude/skills/` are loaded, and web search and fetch are available for docs.",
  ];
  return lines.join("\n");
}

const BROWSERS = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"];

/** Reads the instance's facts with short commands; anything that does not answer counts as absent. */
export const probeInstance = Effect.fn("factory.probeInstance")(function* (
  runner: ProcessRunner["Service"],
  input: { readonly runtimeMode: string; readonly fakeForge: boolean },
) {
  const run = (command: string, args: ReadonlyArray<string>) =>
    runner
      .run({
        command,
        args,
        timeout: "5 seconds",
        timeoutBehavior: "timedOutResult",
        outputMode: "truncate",
      })
      .pipe(
        Effect.map((output) =>
          !output.timedOut && Number(output.code ?? 1) === 0 ? output.stdout.trim() : null,
        ),
        Effect.orElseSucceed(() => null),
      );
  const version = yield* run("docker", ["version", "--format", "{{.Server.Version}}"]);
  const listed =
    version === null || version.length === 0
      ? null
      : yield* run("docker", ["ps", "--format", "{{.Names}}\t{{.Image}}\t{{.Ports}}"]);
  const services = (listed ?? "")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [name = "", image = "", ports = ""] = line.split("\t");
      return { name, image, ports };
    });
  let browser: string | null = null;
  for (const name of BROWSERS) {
    if ((yield* run("sh", ["-c", `command -v ${name}`])) !== null) {
      browser = name;
      break;
    }
  }
  if (
    browser === null &&
    (yield* run("sh", ["-c", 'ls -d "$HOME"/.cache/ms-playwright/chromium*'])) !== null
  )
    browser = "Playwright's Chromium";
  const forge: InstanceOffer["forge"] = input.fakeForge
    ? "factory-only"
    : (yield* run("gh", ["auth", "status"])) !== null
      ? "signed-in"
      : "none";
  return instanceNoteOf({
    docker: version === null || version.length === 0 ? null : { version },
    services,
    browser,
    forge,
    runtimeMode: input.runtimeMode,
  });
});
