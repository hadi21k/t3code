import { type FactoryTimelineEntry, ThreadId } from "@t3tools/contracts";
import { factoryModelName } from "@t3tools/shared/factoryModelName";

import { mergeCauseText } from "./mergePolicy.ts";

type Base = Omit<FactoryTimelineEntry, "tone" | "text">;

const MODE_WORDS: Record<string, string> = {
  "approval-required": "Approval required",
  "auto-accept-edits": "Auto-accept edits",
  auto: "Auto",
  "full-access": "Full access",
};

const str = (value: unknown, fallback = "") => (typeof value === "string" ? value : fallback);
const num = (value: unknown) => (typeof value === "number" ? value : null);
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
const titleOf = (data: Record<string, unknown>) => str(data.title, str(data.stage, "A stage"));
const by = (data: Record<string, unknown>) =>
  str(data.by, "you") === "you" ? "you" : str(data.by);

/** The text cut at a word boundary within `max` characters, with an ellipsis when cut. */
const cutAtWord = (text: string, max: number) => {
  if (text.length <= max) return text;
  const room = text.slice(0, max);
  const space = room.lastIndexOf(" ");
  return `${(space > 0 ? room.slice(0, space) : room).trimEnd()}…`;
};

/** Timeline lines of a run's events (events.md section 9), in the server's English. */
export function factoryRunEntryOf(
  base: Base,
  kind: string,
  data: Record<string, unknown>,
): FactoryTimelineEntry | null {
  const thread = str(data.threadId);
  const url = str(data.url);
  const linkThread = thread.length === 0 ? null : { threadId: ThreadId.make(thread) };
  const linkUrl = url.length === 0 ? null : { url };
  switch (kind) {
    case "run.requested":
      return { ...base, tone: "muted", text: "Starting" };
    case "run.started":
      return { ...base, tone: "info", text: `Run started (attempt ${num(data.attempt) ?? 1})` };
    case "coordinator.decided": {
      const reason = str(data.reason);
      const skipped = Array.isArray(data.skippedTitles)
        ? data.skippedTitles.filter((title) => typeof title === "string")
        : [];
      const who = data.foreman === true ? "Foreman" : "Coordinator";
      const how =
        data.foreman !== true
          ? ""
          : data.again === true
            ? " again"
            : data.outOfOrder === true
              ? " out of the default order"
              : "";
      const chose =
        str(data.stage).length === 0
          ? `${who} stopped to ask you`
          : data.foreman === true && data.stageKind === "pr"
            ? `${who} moved on to the pull request`
            : `${who} ${skipped.length === 0 ? "" : `skipped ${skipped.join(" and ")} and `}${data.foreman === true ? "ran" : "chose"} ${str(data.title, str(data.stage))}${how}`;
      return {
        ...base,
        tone: "muted",
        text: reason.length === 0 ? chose : `${chose}: ${reason}`,
        link: linkThread,
      };
    }
    case "coordinator.refused": {
      const move = record(data.move);
      return {
        ...base,
        tone: data.rule === "proof-missing" || data.rule === "gate-skipped" ? "warn" : "muted",
        text: `${data.foreman === true || data.rule === "proof-missing" ? "Foreman" : "Coordinator"}'s choice of ${str(data.title, str(move.stage, str(move.kind, "a move")))} was refused: ${str(data.detail)}`,
        link: linkThread,
      };
    }
    case "review.finished": {
      const findings = num(data.findings) ?? 0;
      const missing = num(data.missing) ?? 0;
      const route = str(data.route);
      return {
        ...base,
        tone: route === "pass" ? "ok" : route === "not-verified" ? "warn" : "muted",
        text: `Review rated the risk ${str(data.risk, "unknown")}${
          findings === 0 && missing === 0
            ? "; nothing found"
            : `: ${findings} ${findings === 1 ? "finding" : "findings"}, ${missing} missing evidence`
        }${str(data.model).length === 0 ? "" : `, on ${factoryModelName(str(data.model))}`}`,
        link: linkThread,
      };
    }
    case "review.sent-back": {
      const items = Array.isArray(data.items)
        ? data.items.filter((item): item is string => typeof item === "string")
        : [];
      return {
        ...base,
        tone: "warn",
        text: `Review sent the work back to ${str(data.toTitle, str(data.to))}: ${data.cause === "evidence" ? "evidence is missing" : "a defect to fix"}${items.length === 0 ? "" : ` (${cutAtWord(items[0]!, 140)}${items.length > 1 ? `, and ${items.length - 1} more` : ""})`}`,
      };
    }
    case "review.wrote":
      return {
        ...base,
        tone: "warn",
        text: `The review tried to change the work (${str(data.changed)}); its changes were undone and it reviews again`,
        link: linkThread,
      };
    case "pr.refused":
      return {
        ...base,
        tone: "warn",
        text: `The pull request waits until ${(Array.isArray(data.titles) ? data.titles.map((title) => str(title)) : []).join(", ")} ${Array.isArray(data.titles) && data.titles.length === 1 ? "passes" : "pass"} on ${str(data.commit).slice(0, 12)}; ${titleOf(data)} runs first`,
      };
    case "coordinator.defaulted":
      return {
        ...base,
        tone: "warn",
        text:
          str(data.blocked).length > 0
            ? `The coordinator could not start (${str(data.blocked)}); taking the default next stage, ${str(data.title, str(data.stage))}`
            : `Three choices refused; taking the default next stage, ${str(data.title, str(data.stage))}`,
      };
    case "stage.started": {
      const tries = num(data.iteration) ?? 1;
      return {
        ...base,
        tone: "info",
        text: `${titleOf(data)} started${tries > 1 ? `, try ${tries}` : ""}`,
      };
    }
    case "stage.capped":
      return {
        ...base,
        tone: "warn",
        text: `${titleOf(data)} asked for ${MODE_WORDS[str(data.requested)] ?? str(data.requested)} and runs with ${MODE_WORDS[str(data.granted)] ?? str(data.granted)}, the cap on this instance`,
      };
    case "stage.finished": {
      // A review that sends the work back did its job: no failure, its send-back line follows.
      const routed = data.routed === "builder" || data.routed === "verifier";
      const outcome = routed ? "pass" : str(data.outcome);
      const summary = str(data.summary);
      return {
        ...base,
        tone: routed ? "muted" : outcome === "pass" ? "ok" : "err",
        text:
          outcome === "pass"
            ? `${titleOf(data)} finished${summary.length === 0 ? "" : `: ${summary}`}`
            : `${titleOf(data)} ${outcome === "blocked" ? "needs an answer" : "failed"}${summary.length === 0 ? "" : `: ${summary}`}`,
        link: linkThread,
      };
    }
    case "permission.refused":
      return {
        ...base,
        tone: "warn",
        text: `${str(data.stage, "A read-only stage")} tried to change files and was refused: it is read-only`,
        link: linkThread,
      };
    case "permission.asked":
      return {
        ...base,
        tone: "warn",
        text: `${str(data.stage, "A stage")} asks for your answer (${str(data.tool, "an action")})`,
        link: linkThread,
      };
    case "permission.answered":
      return {
        ...base,
        tone: "muted",
        text: `${str(data.stage, "A stage")}'s request was answered`,
        link: linkThread,
      };
    case "gate.asked":
      return { ...base, tone: "warn", text: str(data.text, "Waiting for your approval") };
    case "budget.spent":
      return { ...base, tone: "err", text: str(data.text, "Retries spent. Run paused") };
    case "question.asked":
      return { ...base, tone: "warn", text: `Needs an answer: ${str(data.text)}` };
    case "commands.pending":
      return { ...base, tone: "warn", text: "New check commands wait for your approval" };
    case "commands.unapproved":
      return {
        ...base,
        tone: "info",
        text: "New check commands ran without approval, because this instance is sealed",
      };
    case "merge.refused":
      return {
        ...base,
        tone: "warn",
        text: `${str(data.stage, "A stage")} tried to merge a pull request and was refused: a stage never merges`,
        link: linkThread,
      };
    case "fixer.started":
      return {
        ...base,
        tone: "info",
        text: `${titleOf(data)} kept failing; the fixer is looking for the cause`,
      };
    case "stop.refused":
      return {
        ...base,
        tone: "info",
        text: `${titleOf(data)} asked something that is not yours to answer, so it decides and records it: ${str(data.question)}`,
      };
    case "stage.retried":
      return {
        ...base,
        tone: "warn",
        text:
          str(data.wait).length === 0
            ? `The machine cut ${titleOf(data)} short (${str(data.cause)}); it was started again at once`
            : `The machine cut ${titleOf(data)} short (${str(data.cause)}); retry ${num(data.retry) ?? 1} of ${num(data.of) ?? 3} after ${str(data.wait)}`,
      };
    case "knowledge.saved": {
      const topics = Array.isArray(data.topics) ? data.topics.map((topic) => str(topic)) : [];
      const removed = Array.isArray(data.removed) ? data.removed.map((topic) => str(topic)) : [];
      return {
        ...base,
        tone: "info",
        text: `${str(data.stage)} kept for the next agents: ${topics.join(", ")}${removed.length === 0 ? "" : `; the oldest entries made room: ${removed.join(", ")}`}`,
      };
    }
    case "decision.recorded":
      return { ...base, tone: "info", text: `${titleOf(data)} decided: ${str(data.text)}` };
    // The verifier and its evidence (D41).
    case "task.classified":
      return {
        ...base,
        tone: "info",
        text: `${str(data.stage, "A stage")} classified the task as ${str(data.type)}, ${str(data.risk)} risk: ${str(data.reason)}`,
      };
    case "evidence.kept":
      return {
        ...base,
        tone: "info",
        text: `${str(data.phase) === "before" ? "Before the change" : "After the change"}, the verifier kept ${num(data.files) ?? 0} ${num(data.files) === 1 ? "file" : "files"} as evidence on ${str(data.commit).slice(0, 12)}`,
      };
    case "verify.premise":
      return {
        ...base,
        tone: "warn",
        text:
          str(data.reason) === "cannot-reproduce"
            ? "The verifier could not reproduce the bug before any fix, so the task ends here"
            : "The check already passed before any change, so the task ends here",
        link: linkThread,
      };
    case "evidence.stale":
      return {
        ...base,
        tone: "warn",
        text: `A commit came after the proof, so ${(Array.isArray(data.titles) ? data.titles.map((title) => str(title)) : []).join(", ")} run again on ${str(data.commit).slice(0, 12)}`,
      };
    case "pr.undescribed":
      return {
        ...base,
        tone: "warn",
        text: "The pull request's verification table could not be written; the next push writes it again",
      };
    case "pr.held": {
      const files = Array.isArray(data.files) ? data.files.length : 0;
      return {
        ...base,
        tone: "warn",
        text: `The pull request waits: ${files} ${files === 1 ? "change has" : "changes have"} no commit, so ${titleOf(data)} commits what belongs to the task first`,
      };
    }
    case "check.pre-existing":
      return {
        ...base,
        tone: "warn",
        text: `${str(data.name)} already fails on the base branch, so it does not fail this task${str(data.followUp).length === 0 ? "" : `; follow-up task ${str(data.followUp)}`}`,
      };
    case "fixer.finished": {
      const cause = str(data.cause);
      const outcome = str(data.outcome);
      return {
        ...base,
        tone: outcome === "fixed" ? "ok" : "warn",
        text:
          outcome === "fixed"
            ? `Fixer fixed it${cause.length === 0 ? "" : `: ${cause}`}`
            : outcome === "owner"
              ? `Fixer found something only you can do${cause.length === 0 ? "" : `: ${cause}`}`
              : `Fixer could not fix it${cause.length === 0 ? "" : `: ${cause}`}`,
        link: linkThread,
      };
    }
    case "approval.decided": {
      const decision = str(data.decision);
      const comment = str(data.comment);
      return {
        ...base,
        tone:
          decision === "approve" || decision === "retry"
            ? "ok"
            : decision === "reject"
              ? "err"
              : "warn",
        text:
          decision === "approve"
            ? `Approved by ${by(data)}`
            : decision === "retry"
              ? `Resumed by ${by(data)}`
              : decision === "reject"
                ? `Rejected by ${by(data)}: ${comment}`
                : `Changes requested by ${by(data)}: ${comment}`,
      };
    }
    case "question.answered":
      return { ...base, tone: "ok", text: `Answered by ${by(data)}: ${str(data.comment)}` };
    case "commands.approved":
      return { ...base, tone: "ok", text: `Check commands approved by ${by(data)}` };
    case "approval.withdrawn":
      return { ...base, tone: "muted", text: "Question closed by the cancel" };
    case "approval.ignored":
      return {
        ...base,
        tone: "warn",
        text: "An answer that did not come from the factory was ignored; asking again",
      };
    case "run.paused":
      return { ...base, tone: "err", text: `Stopped: ${str(data.detail, "a step failed")}` };
    case "run.resumed":
      return { ...base, tone: "info", text: `Resumed by ${by(data)}` };
    case "pr.opened":
      return {
        ...base,
        tone: "ok",
        text: `Pull request #${num(data.number) ?? "?"} opened`,
        link: linkUrl,
      };
    case "pr.feedback": {
      const comments = Array.isArray(data.comments) ? data.comments.length : 0;
      return {
        ...base,
        tone: "warn",
        text: `${comments} new review comment${comments === 1 ? "" : "s"} on #${num(data.number) ?? "?"}, back to Build (round ${num(data.round) ?? 1} of ${num(data.rounds) ?? 3})`,
      };
    }
    case "pr.comment.outside": {
      const excerpt = str(data.excerpt);
      return {
        ...base,
        tone: "muted",
        text: `Comment on #${num(data.number) ?? "?"} by ${str(data.author, "someone")}, who has no write access, not sent to an agent${excerpt.length === 0 ? "" : `: ${excerpt}`}`,
        link: linkUrl,
      };
    }
    case "pr.pushed":
      return {
        ...base,
        tone: "info",
        text: `Fix pushed to #${num(data.number) ?? "?"} (round ${num(data.round) ?? 1})`,
      };
    case "pr.merged":
      return {
        ...base,
        tone: "ok",
        text: `Pull request #${num(data.number) ?? "?"} merged${data.by === "factory" ? " by the factory" : ""}`,
        link: linkUrl,
      };
    case "merge.readiness": {
      const checks = Array.isArray(data.checks) ? data.checks.map(record) : [];
      const open = checks.filter((check) => check.state !== "met");
      // Names the first condition that holds it back, and how many others do.
      const first = mergeCauseText(str(open[0]?.cause));
      const more = open.length > 1 ? ` and ${open.length - 1} more` : "";
      return {
        ...base,
        tone: data.ready === true ? "ok" : "muted",
        text:
          data.ready === true
            ? "Ready to merge: every condition met"
            : `Not ready to merge: ${first}${more}`,
      };
    }
    case "merge.queued":
      return {
        ...base,
        tone: "info",
        text: `The repository took the merge of #${num(data.number) ?? "?"} into its queue`,
      };
    case "merge.declined":
      return {
        ...base,
        tone: "warn",
        text: `The repository did not accept the merge of #${num(data.number) ?? "?"}. The factory tries again at its next look`,
      };
    case "merge.readiness.cleared":
      // A push clears it quietly: the next look reports on the new commit.
      return data.level === 1
        ? {
            ...base,
            tone: "muted",
            text: "Readiness report withdrawn: you merge this project's pull requests again",
          }
        : null;
    case "merge.watching":
      return {
        ...base,
        tone: "info",
        text: "Watching the base branch after the merge",
      };
    case "merge.watched": {
      const names = Array.isArray(data.names)
        ? data.names.filter((n) => typeof n === "string")
        : [];
      const listed = names.length === 0 ? "" : ` (${names.join(", ")})`;
      return data.after === "broken"
        ? {
            ...base,
            tone: "err",
            text:
              data.cause === "ci"
                ? `The base branch's CI failed after the merge${listed}`
                : `The project's checks failed on the base branch after the merge${listed}`,
          }
        : data.after === "unknown"
          ? {
              ...base,
              tone: "warn",
              text:
                data.unsure === "ci-unread"
                  ? "The factory could not read the base branch's CI after the merge"
                  : data.unsure === "checks-unrun"
                    ? "The project's checks could not run on the base branch after the merge"
                    : data.unsure === "stopped"
                      ? "The watch of the base branch was stopped"
                      : "The base branch's CI did not finish after the merge",
            }
          : { ...base, tone: "ok", text: "The base branch passed after the merge" };
    }
    case "merge.reverted":
      return {
        ...base,
        tone: data.merged === true ? "warn" : "err",
        text:
          data.merged === true
            ? `Merged #${num(data.revert) ?? "?"}, which reverts #${num(data.number) ?? "?"}`
            : `Opened the revert #${num(data.revert) ?? "?"}, but the repository did not accept its merge. The base branch stays broken until you merge it`,
        link: linkUrl,
      };
    case "merge.revert.failed":
      return {
        ...base,
        tone: "err",
        text: `Could not open the revert of #${num(data.number) ?? "?"}. The base branch stays broken until you revert it`,
      };
    case "merge.revert.proposed":
      return {
        ...base,
        tone: "warn",
        text: `Proposed the revert #${num(data.revert) ?? "?"} of your merge of #${num(data.number) ?? "?"}`,
        link: linkUrl,
      };
    case "task.rework":
      return { ...base, tone: "warn", text: "Back in Ready to build the change again" };
    case "pr.closed":
      return {
        ...base,
        tone: "err",
        text: `Pull request #${num(data.number) ?? "?"} closed without merging`,
        link: linkUrl,
      };
    case "run.cancelled":
      return { ...base, tone: "muted", text: "Run cancelled. Back in Backlog" };
    case "run.ended":
      return { ...base, tone: "muted", text: "Run ended" };
    case "run.reconciled":
      return { ...base, tone: "err", text: "The run this task pointed to is missing" };
    default:
      return null;
  }
}
