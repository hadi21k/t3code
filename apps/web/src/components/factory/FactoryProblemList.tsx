import type { FactoryDefinitionProblem } from "@t3tools/contracts";
import { T } from "gt-react";

/** What a save answers: written, refused with the folder's problems, or not sent at all. */
export type FactorySaveOutcome =
  | { readonly kind: "written" }
  | { readonly kind: "invalid"; readonly problems: ReadonlyArray<FactoryDefinitionProblem> }
  | { readonly kind: "failed" };

export type FactorySave = (
  changes: ReadonlyArray<{ readonly path: string; readonly content: string | null }>,
) => Promise<FactorySaveOutcome>;

/** Problems a refused save found in the folder, each with the file it is in. */
export function FactoryProblemList({
  problems,
}: {
  readonly problems: ReadonlyArray<FactoryDefinitionProblem>;
}) {
  return (
    <div
      role="alert"
      className="rounded-lg border border-destructive/32 bg-destructive/4 px-3 py-2 text-sm"
    >
      <p className="font-medium text-destructive-foreground">
        <T>Not saved. The setup would not work with this change:</T>
      </p>
      <ul className="mt-1 space-y-0.5 text-muted-foreground">
        {problems.map((problem) => (
          <li key={`${problem.file}:${problem.path}:${problem.message}`}>
            {problem.file === undefined ? null : (
              <span className="font-mono text-foreground text-xs">{problem.file} </span>
            )}
            {problem.message}
          </li>
        ))}
      </ul>
    </div>
  );
}
