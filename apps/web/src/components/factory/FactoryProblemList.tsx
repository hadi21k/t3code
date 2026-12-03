import type { FactoryDefinitionProblem } from "@t3tools/contracts";
import { T, useMessages } from "gt-react";

import { factoryProblemArea, factoryProblemText } from "./factorySetup.logic";

/** What a save answers: written, refused with the setup's problems, or not sent at all. */
export type FactorySaveOutcome =
  | { readonly kind: "written" }
  | { readonly kind: "invalid"; readonly problems: ReadonlyArray<FactoryDefinitionProblem> }
  | { readonly kind: "failed" };

export type FactorySave = (
  changes: ReadonlyArray<{ readonly path: string; readonly content: string | null }>,
) => Promise<FactorySaveOutcome>;

/**
 * Why a change was not saved, as the inline error lines T3 Code's forms show. In the text view
 * (`asWritten`) the server's own sentences stay, since that view shows the files themselves.
 */
export function FactoryProblemList({
  problems,
  asWritten = false,
}: {
  readonly problems: ReadonlyArray<FactoryDefinitionProblem>;
  readonly asWritten?: boolean;
}) {
  const resolve = useMessages();
  return (
    <div role="alert" className="space-y-1 text-destructive text-xs">
      <p>
        <T>Not saved. The setup would not work with this change.</T>
      </p>
      <ul className="space-y-0.5">
        {problems.map((problem) => (
          <li key={`${problem.file}:${problem.path}:${problem.code}:${problem.message}`}>
            {asWritten
              ? problem.message
              : `${factoryProblemArea(problem, resolve)}: ${factoryProblemText(problem, resolve)}`}
          </li>
        ))}
      </ul>
    </div>
  );
}
