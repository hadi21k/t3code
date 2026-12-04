/**
 * The evidence policy a starter offers (D41), fitted to what the project's root shows it is: a
 * site or app with pages, a service with endpoints, or a command or library. Never a web-only
 * default (D55): a project with no page gets no page rule.
 */

const PAGE_PACKAGES = [
  "react",
  "react-dom",
  "vue",
  "svelte",
  "@sveltejs/kit",
  "next",
  "nuxt",
  "@angular/core",
  "astro",
  "solid-js",
  "preact",
  "vite",
];
const SERVER_PACKAGES = ["express", "fastify", "koa", "hono", "@nestjs/core", "@hapi/hapi"];
/** Root names that say the project serves pages: Django, Rails, a static site. */
const PAGE_ROOTS = ["index.html", "manage.py", "config.ru", "templates"];
/** Root names that say the project describes endpoints. */
const API_ROOTS = ["openapi.yaml", "openapi.yml", "openapi.json", "swagger.yaml", "swagger.json"];

const dependenciesOf = (packageJson: string | null): ReadonlySet<string> => {
  if (packageJson === null) return new Set();
  try {
    const parsed = JSON.parse(packageJson) as Record<string, unknown>;
    return new Set(
      ["dependencies", "devDependencies", "peerDependencies"].flatMap((field) => {
        const value = parsed[field];
        return typeof value === "object" && value !== null ? Object.keys(value) : [];
      }),
    );
  } catch {
    return new Set();
  }
};

export interface ProjectShape {
  readonly pages: boolean;
  readonly endpoints: boolean;
}

export function projectShapeOf(input: {
  readonly rootNames: ReadonlySet<string>;
  readonly packageJson: string | null;
}): ProjectShape {
  const dependencies = dependenciesOf(input.packageJson);
  return {
    pages:
      PAGE_PACKAGES.some((name) => dependencies.has(name)) ||
      PAGE_ROOTS.some((name) => input.rootNames.has(name)),
    endpoints:
      SERVER_PACKAGES.some((name) => dependencies.has(name)) ||
      API_ROOTS.some((name) => input.rootNames.has(name)),
  };
}

/** The starter's `evidence.yaml`: one rule per kind of change the project can have. */
export function starterEvidencePolicy(shape: ProjectShape): string {
  const bugNeeds = shape.pages
    ? "[recording, screenshot]"
    : shape.endpoints
      ? "[request, log]"
      : "[command-output, test-report]";
  return [
    "# What the verifier must show for each kind of change, and what the reviewer holds it to.",
    "# Edited in Settings > Factory. With no rule, the verifier picks the evidence itself.",
    "",
    "rules:",
    "  - name: bug-fix",
    "    when: A bug fix, shown failing before the fix and passing after it",
    `    needs: ${bugNeeds}`,
    ...(shape.pages
      ? [
          "  - name: page-change",
          "    when: A change a person sees or clicks on a page",
          "    needs: [recording, screenshot]",
        ]
      : []),
    ...(shape.endpoints
      ? [
          "  - name: endpoint-change",
          "    when: A change to what an endpoint accepts or returns",
          "    needs: [request]",
        ]
      : []),
    "  - name: behaviour-change",
    "    when: Any other change to what the project does",
    "    needs: [command-output, test-report]",
    "",
  ].join("\n");
}
