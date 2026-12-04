import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { factoryDockerRunOf } from "@t3tools/shared/factorySetupFile";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";

import { newFactoryRequestId } from "./factoryBoard.logic";
import { factoryProblemArea, factoryProblemText } from "./factorySetup.logic";
import { factoryFailureToast } from "./factoryToast";

/**
 * Stores a starter setup for a project that has none. The server refuses once it has one, so a
 * second click or another device's click changes nothing.
 */
export function FactoryStarterButton({
  environmentId,
  projectId,
  offline,
  size = "sm",
  onCreated,
  review,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly offline: boolean;
  readonly size?: "xs" | "sm";
  /** Runs after a write, and after a refusal that found a setup already there. */
  readonly onCreated: () => void;
  /** Offered on the success toast, where the owner reviews the starter's checks. */
  readonly review?: { readonly label: string; readonly onClick: () => void };
}) {
  const gt = useGT();
  const resolve = useMessages();
  const allowed = useAtomValue(factory.createStarter.permissionAtom(environmentId));
  const createStarter = useAtomCommand(factory.createStarter, {
    label: "factory create starter",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);

  const create = async () => {
    setBusy(true);
    const result = await createStarter({
      environmentId,
      input: { requestId: newFactoryRequestId(), projectId },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      const failed = squashAtomCommandFailure(result) as { readonly reason?: string } | null;
      if (failed?.reason === "save-conflict") {
        toastManager.add({
          type: "info",
          title: gt("This project already has a setup, so nothing was written."),
        });
        onCreated();
        return;
      }
      factoryFailureToast(gt("Could not create the starter setup"), result);
      return;
    }
    if (result.value.drafting === true) {
      toastManager.add({
        type: "info",
        title: gt("Drafting a setup from the project's own files"),
        description: gt(
          "Each check it finds is tried on the base branch first. The setup appears in Setup in a few minutes.",
        ),
        ...(review === undefined
          ? {}
          : { actionProps: { children: review.label, onClick: review.onClick } }),
      });
      onCreated();
      return;
    }
    if (!result.value.written) {
      const first = result.value.problems.find((problem) => problem.severity === "error");
      factoryFailureToast(
        gt("Could not create the starter setup"),
        first === undefined
          ? gt("The starter setup would not work for this project.")
          : `${factoryProblemArea(first, resolve)}: ${factoryProblemText(first, resolve)}`,
      );
      return;
    }
    toastManager.add({
      type: "success",
      title: gt("Starter setup saved"),
      description: gt("Look over its checks in Setup before the first task runs."),
      ...(review === undefined
        ? {}
        : { actionProps: { children: review.label, onClick: review.onClick } }),
    });
    onCreated();
  };

  return (
    <Button size={size} disabled={offline || !allowed || busy} onClick={() => void create()}>
      {busy ? <Spinner size="sm" /> : null}
      <T>Create a starter setup</T>
    </Button>
  );
}

/**
 * A starter's drafted commands, waiting for the owner before they run once on the base branch.
 * An instance that is not sealed runs no command whose text the owner has not seen (ADR 0014).
 */
export function FactoryStarterApproval({
  environmentId,
  projectId,
  offline,
  commands,
  onAnswered,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly offline: boolean;
  readonly commands: ReadonlyArray<{
    readonly name: string;
    readonly run: string;
    readonly fallback?: string;
    readonly source: string;
  }>;
  readonly onAnswered: () => void;
}) {
  const gt = useGT();
  const allowed = useAtomValue(factory.createStarter.permissionAtom(environmentId));
  const answerStarter = useAtomCommand(factory.createStarter, {
    label: "factory answer starter",
    reportFailure: false,
  });
  const [busy, setBusy] = useState<"approve" | "skip" | null>(null);
  const answer = async (choice: "approve" | "skip") => {
    setBusy(choice);
    const result = await answerStarter({
      environmentId,
      input: { requestId: newFactoryRequestId(), projectId, answer: choice },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      factoryFailureToast(gt("Could not answer the starter"), result);
    }
    onAnswered();
  };
  const disabled = offline || !allowed || busy !== null;
  return (
    <SettingsSection
      title={gt("Checks to try")}
      headerAction={
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={disabled}
            onClick={() => void answer("skip")}
          >
            {busy === "skip" ? <Spinner size="sm" /> : null}
            <T>Save without trying</T>
          </Button>
          <Button size="xs" disabled={disabled} onClick={() => void answer("approve")}>
            {busy === "approve" ? <Spinner size="sm" /> : null}
            <T>Try them</T>
          </Button>
        </div>
      }
    >
      <SettingsRow
        title={gt("The starter found these checks in the project's own files")}
        description={gt(
          "Each one runs as written on the project's base branch on this server; one that fails here runs once more in the Docker image shown under it. Only the ones that pass are offered. Save without trying keeps them all; every task then asks you before it runs them.",
        )}
      />
      {commands.map((command) => {
        const docker = factoryDockerRunOf(command.run);
        const second = command.fallback === undefined ? null : factoryDockerRunOf(command.fallback);
        return (
          <SettingsRow
            key={command.name}
            title={command.name}
            description={
              <>
                <span className="block break-all whitespace-pre-wrap font-mono">{command.run}</span>
                {command.fallback === undefined ? null : (
                  <span className="mt-0.5 block break-all whitespace-pre-wrap font-mono">
                    {command.fallback}
                  </span>
                )}
                <span className="mt-0.5 block">{command.source}</span>
              </>
            }
            status={
              docker !== null
                ? gt("Runs in Docker: {image}", { image: docker.image })
                : second !== null
                  ? gt("If it fails here, runs again in Docker: {image}", { image: second.image })
                  : undefined
            }
          />
        );
      })}
    </SettingsSection>
  );
}
