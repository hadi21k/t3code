import type { FactoryDefinitionFile } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { InfoIcon } from "lucide-react";
import { useState } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";

import type { FactorySave } from "./FactoryProblemList";
import { factoryProblemArea, factoryProblemText } from "./factorySetup.logic";
import { factoryFailureToast } from "./factoryToast";
import { factoryReviewUpgrade } from "./factoryReviewUpgrade.logic";

/** Offered to a setup made before the review could check the whole run. */
export function FactoryReviewUpgradeNotice(props: {
  readonly files: ReadonlyArray<FactoryDefinitionFile>;
  readonly readOnly: boolean;
  readonly save: FactorySave;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [busy, setBusy] = useState(false);
  const changes = factoryReviewUpgrade(props.files);
  if (changes === null) return null;
  const add = async () => {
    setBusy(true);
    try {
      const outcome = await props.save(changes);
      if (outcome.kind === "invalid") {
        const first = outcome.problems.find((problem) => problem.severity === "error");
        factoryFailureToast(
          gt("Could not add the review"),
          first === undefined
            ? gt("The setup would not work with this change.")
            : `${factoryProblemArea(first, resolve)}: ${factoryProblemText(first, resolve)}`,
        );
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <Alert variant="info">
      <InfoIcon aria-hidden />
      <AlertTitle>
        <T>Review the whole run</T>
      </AlertTitle>
      <AlertDescription>
        <T>
          The review can now check how the whole task was done, not only the change, run the project
          to test its doubts, and rate the risk. Its model follows the task's risk.
        </T>
      </AlertDescription>
      <AlertAction>
        <Button
          size="sm"
          variant="outline"
          disabled={props.readOnly || busy}
          onClick={() => void add()}
        >
          {busy ? <Spinner size="sm" /> : null}
          <T>Add the review</T>
        </Button>
      </AlertAction>
    </Alert>
  );
}
