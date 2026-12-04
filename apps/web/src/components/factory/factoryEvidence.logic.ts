import type {
  FactoryEvidence,
  FactoryEvidenceKind,
  FactoryRisk,
  FactoryTaskType,
} from "@t3tools/contracts";
import { msg } from "gt-react";

/** What each kind of evidence is called on screen, in settings and on the task page. */
export const EVIDENCE_KINDS: ReadonlyArray<{
  readonly id: FactoryEvidenceKind;
  readonly label: string;
}> = [
  { id: "recording", label: msg("Recording", { $context: "a kind of evidence" }) },
  { id: "screenshot", label: msg("Screenshot", { $context: "a kind of evidence" }) },
  { id: "trace", label: msg("Trace", { $context: "a kind of evidence" }) },
  { id: "log", label: msg("Log", { $context: "a kind of evidence" }) },
  { id: "request", label: msg("Request and response", { $context: "a kind of evidence" }) },
  { id: "query", label: msg("Query result", { $context: "a kind of evidence" }) },
  { id: "test-report", label: msg("Test report", { $context: "a kind of evidence" }) },
  { id: "command-output", label: msg("Command output", { $context: "a kind of evidence" }) },
  { id: "proof", label: msg("Proof", { $context: "a kind of evidence" }) },
];

const SAVED_CHECK_LABEL = msg("Saved check", {
  $context: "the steps the verifier saved to run again after the change",
});

export const evidenceKindLabel = (kind: FactoryEvidence["kind"]): string =>
  kind === "check"
    ? SAVED_CHECK_LABEL
    : (EVIDENCE_KINDS.find((entry) => entry.id === kind)?.label ?? kind);

export const TASK_TYPES: ReadonlyArray<{ readonly id: FactoryTaskType; readonly label: string }> = [
  { id: "bug", label: msg("Bug", { $context: "a factory task type" }) },
  { id: "feature", label: msg("Feature", { $context: "a factory task type" }) },
  { id: "refactor", label: msg("Refactor", { $context: "a factory task type" }) },
  { id: "docs", label: msg("Docs", { $context: "a factory task type" }) },
  { id: "config", label: msg("Config", { $context: "a factory task type" }) },
];

export const RISK_LABEL: Record<FactoryRisk, string> = {
  low: msg("Low", { $context: "a factory task's risk" }),
  medium: msg("Medium", { $context: "a factory task's risk" }),
  high: msg("High", { $context: "a factory task's risk" }),
};

/** The task's evidence by run: before the change, then after it, newest run last. */
export function evidenceRuns(evidence: ReadonlyArray<FactoryEvidence>): ReadonlyArray<{
  readonly key: string;
  readonly phase: FactoryEvidence["phase"];
  readonly commit: string | null;
  readonly stale: boolean;
  readonly items: ReadonlyArray<FactoryEvidence>;
}> {
  const runs = new Map<string, Array<FactoryEvidence>>();
  for (const item of evidence) {
    // Ids are `<run>:<step>:<n>`: the run and step name one verifier run.
    const key = item.id.split(":").slice(0, -1).join(":");
    const held = runs.get(key) ?? [];
    held.push(item);
    runs.set(key, held);
  }
  return [...runs.entries()].map(([key, items]) => ({
    key,
    phase: items[0]!.phase,
    commit: items[0]!.commit,
    stale: items.every((item) => item.stale),
    items,
  }));
}
