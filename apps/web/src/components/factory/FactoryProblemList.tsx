import type { FactoryDefinitionProblem } from "@t3tools/contracts";
import { T } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";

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
    <Alert variant="error" role="alert">
      <TriangleAlertIcon />
      <AlertTitle>
        <T>Not saved. The setup would not work with this change:</T>
      </AlertTitle>
      <AlertDescription>
        <ul className="space-y-0.5">
          {problems.map((problem) => (
            <li key={`${problem.file}:${problem.path}:${problem.message}`}>
              {problem.file === undefined ? null : (
                <span className="font-mono text-xs">{problem.file} </span>
              )}
              {problem.message}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
