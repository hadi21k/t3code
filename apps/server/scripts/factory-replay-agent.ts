#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off
/**
 * A free, scripted ACP agent that submits a factory stage's result through T3's MCP tool, so
 * factory runs are proven through the real server without a paid model. How to register it and
 * steer it: docs/operations/fork.md, "Proving factory runs for free".
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

const MODEL_ID = "factory-stage";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const OUTPUT_TOOL = "t3_submit_output";

interface JsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: unknown;
}

interface McpTarget {
  readonly url: string;
  readonly headers: Record<string, string>;
}

interface AgentProfile {
  readonly instructions?: string;
  readonly tools?: ReadonlyArray<string>;
}

interface Session {
  readonly cwd: string;
  readonly mcp: McpTarget | undefined;
  readonly profile: AgentProfile | undefined;
  mode: string;
  promptCount: number;
  cancel: (() => void) | undefined;
}

export interface StageResult {
  readonly outcome: "pass" | "fail" | "blocked";
  summary: string;
  readonly criteria: ReadonlyArray<{ id: string; verdict: string; evidence: string }>;
  readonly findings: ReadonlyArray<string>;
  readonly question: string | null;
  readonly ownerReason?: "business-rule";
  readonly decisions?: ReadonlyArray<string>;
}

/**
 * A verifier turn (D41): one command-output file per criterion in the folder its brief names.
 * Before the change every criterion fails, unless `[replay:already-works]`; after it every
 * criterion passes, unless `[replay:verify-fail]`. `[replay:type:<type>]` classifies the task.
 */
export function scriptedVerification(text: string, write: (path: string, body: string) => void) {
  const ids = [...new Set([...text.matchAll(/^\s*-\s+(AC[\w.-]*):/gm)].map((match) => match[1]!))];
  const folder = /Save every piece of evidence as a file in (\S+) and/.exec(text)?.[1];
  const before = text.includes("This run is before");
  const holds = before
    ? text.includes("[replay:already-works]")
    : !text.includes("[replay:verify-fail]");
  const verdict = holds ? "pass" : "fail";
  const evidence = ids.map((id) => {
    const file = `${id.toLowerCase()}.txt`;
    if (folder !== undefined) write(`${folder}/${file}`, `$ replay check ${id}\n${verdict}\n`);
    return { file, kind: "command-output", criterion: id, note: `The replay check for ${id}.` };
  });
  const type = /\[replay:type:(bug|feature|refactor|docs|config)\]/.exec(text)?.[1] ?? "feature";
  return {
    outcome: "pass" as const,
    summary: `Replay verifier ran the check ${before ? "before" : "after"} the change.`,
    check: ids.map((id) => `- ${id}: run \`replay check ${id}\`; it prints pass.`).join("\n"),
    criteria: ids.map((id) => ({
      id,
      verdict,
      method: "command output",
      evidence: `The replay check printed ${verdict}.`,
    })),
    evidence,
    findings: [],
    question: null,
    ...(text.includes("This task has no type yet")
      ? { classification: { type, risk: "low", reason: "Replay verifier classified it." } }
      : {}),
  };
}

/**
 * A review of the whole run (D42): a test report file and every criterion passing, low risk.
 * `[replay:review-missing]` names the first criterion's recording missing on the first review,
 * and `[replay:review-defect]` finds a high-severity defect on the first review.
 */
export function scriptedReview(text: string, write: (path: string, body: string) => void) {
  const ids = [...new Set([...text.matchAll(/^\s*-\s+(AC[\w.-]*):/gm)].map((match) => match[1]!))];
  const folder = /that bears on your verdict as files in (\S+) and/.exec(text)?.[1];
  // An earlier review shows in the run's record by its summary.
  const first = !text.includes("Replay reviewer read the run.");
  const missing = first && text.includes("[replay:review-missing]") && ids.length > 0;
  const defect = first && text.includes("[replay:review-defect]");
  if (folder !== undefined) write(`${folder}/review.txt`, "$ replay review\nok\n");
  return {
    outcome: missing || defect ? ("fail" as const) : ("pass" as const),
    summary: "Replay reviewer read the run.",
    criteria: ids.map((id, index) => ({
      id,
      verdict: missing && index === 0 ? ("not-verified" as const) : ("pass" as const),
      evidence: "The replay review saw the evidence.",
    })),
    findings: defect
      ? [
          {
            severity: "high" as const,
            category: "correctness" as const,
            file: "replay-change.txt",
            line: 1,
            text: "The replay change is incomplete.",
            fix: "Write the change again.",
          },
        ]
      : [],
    process: [],
    missingEvidence: missing ? [{ criterion: ids[0]!, what: "A recording of the change." }] : [],
    risk: { rating: "low" as const, reasons: ["A replay change touches one file."] },
    evidence: [
      {
        file: "review.txt",
        kind: "command-output" as const,
        criterion: null,
        note: "Replay review.",
      },
    ],
    question: null,
  };
}

/** The run's answer to a question that was not the owner's (D39). */
const TOLD_TO_DECIDE = "This is not the owner's to answer.";

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const nameValuePairs = (value: unknown): Record<string, string> =>
  Object.fromEntries(
    (Array.isArray(value) ? value : []).flatMap((entry) => {
      const pair = record(entry);
      return typeof pair?.name === "string" && typeof pair.value === "string"
        ? [[pair.name, pair.value] as const]
        : [];
    }),
  );

/** T3's MCP endpoint: an http entry as given, or the endpoint its stdio bridge would reach. */
export function t3McpTarget(mcpServers: unknown): McpTarget | undefined {
  const servers = Array.isArray(mcpServers) ? mcpServers.map(record) : [];
  const t3 = servers.find((server) => server?.name === "t3-code");
  if (typeof t3?.url === "string") return { url: t3.url, headers: nameValuePairs(t3.headers) };
  const env = { ...nameValuePairs(t3?.env) };
  const url = env.T3_ACP_MCP_ENDPOINT ?? process.env.T3_ACP_MCP_ENDPOINT;
  const authorization = env.T3_ACP_MCP_AUTHORIZATION ?? process.env.T3_ACP_MCP_AUTHORIZATION;
  if (url === undefined) return undefined;
  return { url, headers: authorization === undefined ? {} : { authorization } };
}

function promptText(prompt: unknown): string {
  return (Array.isArray(prompt) ? prompt : [])
    .map((block) => {
      const entry = record(block);
      if (entry?.type === "text" && typeof entry.text === "string") return entry.text;
      const resource = record(entry?.resource);
      return typeof resource?.text === "string" ? resource.text : "";
    })
    .join("\n");
}

export function stageTitleOf(text: string): string | undefined {
  return /You are the (.+?) stage\b/.exec(text)?.[1]?.trim();
}

/** The scripted result for a prompt; `extraSummary` lines join the summary. */
export function scriptedResult(
  text: string,
  extraSummary: ReadonlyArray<string> = [],
): StageResult {
  const stage = stageTitleOf(text);
  const ids = [...new Set([...text.matchAll(/^\s*-\s+(AC[\w.-]*):/gm)].map((match) => match[1]!))];
  const failStages = [...text.matchAll(/\[replay:fail:([^\]]+)\]/gi)].map((match) =>
    match[1]!.trim().toLowerCase(),
  );
  const fails = stage !== undefined && failStages.includes(stage.toLowerCase());
  // `[replay:unsure]` asks with no owner-only reason; told to decide, it decides and records it.
  const decided = text.includes(TOLD_TO_DECIDE);
  const unsure =
    !fails && !decided && stage !== undefined && text.includes(`[replay:unsure:${stage}]`);
  const blocked = (!fails && text.includes("[replay:blocked]")) || unsure;
  const verdict = fails ? "fail" : blocked ? "not-verified" : "pass";
  const summary = [
    fails
      ? `Replay ${stage} stage failed on request.`
      : blocked
        ? "Replay stage is blocked on request."
        : "Replay stage done.",
    ...extraSummary,
  ].join(" ");
  return {
    outcome: fails ? "fail" : blocked ? "blocked" : "pass",
    summary,
    criteria: ids.map((id) => ({ id, verdict, evidence: `Replay agent marked ${id} ${verdict}.` })),
    findings: fails ? [`Replay finding: the ${stage} stage was told to fail.`] : [],
    question: blocked ? "Replay question: which way should this go?" : null,
    ...(blocked && !unsure ? { ownerReason: "business-rule" as const } : {}),
    ...(decided ? { decisions: ["Replay decision: took the reading that fits the task."] } : {}),
  };
}

export const isFixerBrief = (text: string) => text.includes("You are the fixer.");

/** A Planner's turn on a whole objective (D47), by the brief's own job line. */
export const isBreakdownBrief = (text: string) =>
  text.includes("Break this objective into tasks.") ||
  text.includes("Break the work left of this objective into tasks.");

/**
 * A breakdown in two milestones: two independent tasks first, then one that waits on the first.
 * `[replay:breakdown-one]` in the objective's goal gives a single task instead.
 */
export function scriptedBreakdown(text: string) {
  const title = /^## Objective: (.+)$/m.exec(text)?.[1]?.trim() ?? "the objective";
  const replanned = text.includes("Break the work left of this objective into tasks.");
  const task = (
    ref: string,
    name: string,
    blockedBy: ReadonlyArray<string>,
    milestone: number,
  ) => ({
    ref,
    title: `${name} of ${title}`,
    description: `The ${name.toLowerCase()} of ${title}, in its own pull request.`,
    criteria: [`The ${name.toLowerCase()} of ${title} is in place`],
    blockedBy,
    milestone,
  });
  if (text.includes("[replay:breakdown-one]") || replanned) {
    return {
      summary: "One task covers the work.",
      milestones: [{ title: replanned ? "The rest" : "All of it" }],
      tasks: [task("t1", replanned ? "Rest" : "Whole change", [], 0)],
    };
  }
  return {
    summary: "Two independent parts first, then the part that builds on the first.",
    milestones: [{ title: "Foundations" }, { title: "On top" }],
    tasks: [
      task("t1", "First part", [], 0),
      task("t2", "Second part", [], 0),
      task("t3", "Third part", ["t1"], 1),
    ],
  };
}

export interface FixerResult {
  readonly outcome: "fixed" | "owner" | "failed";
  readonly cause: string;
  readonly summary: string;
  readonly ownerReason: "sign-in" | "business-rule" | "visible-action" | null;
  readonly question: string | null;
}

/**
 * A fixer turn: `[replay:fix:<command>]` runs that shell command in the worktree and reports it
 * fixed when it exits 0; `[replay:owner]` hands a sign-in to the owner; otherwise it fails.
 */
export function scriptedFix(text: string, run: (command: string) => boolean): FixerResult {
  const command = /\[replay:fix:([^\]]+)\]/i.exec(text)?.[1]?.trim();
  if (command !== undefined) {
    return run(command)
      ? {
          outcome: "fixed",
          cause: `A service the checks need was not running; ran: ${command}`,
          summary: `Ran ${command}.`,
          ownerReason: null,
          question: null,
        }
      : {
          outcome: "failed",
          cause: `The fix command failed: ${command}`,
          summary: "",
          ownerReason: null,
          question: null,
        };
  }
  if (text.includes("[replay:owner]")) {
    return {
      outcome: "owner",
      cause: "The checks need a key only the owner holds",
      summary: "",
      ownerReason: "sign-in",
      question: "Replay question: add the sandbox key to this instance's secrets?",
    };
  }
  return {
    outcome: "failed",
    cause: "Replay fixer found nothing to fix",
    summary: "",
    ownerReason: null,
    question: null,
  };
}

const runShell = (cwd: string) => (command: string) => {
  try {
    NodeChildProcess.execFileSync("sh", ["-c", command], {
      cwd,
      stdio: "ignore",
      timeout: 300_000,
    });
    return true;
  } catch {
    return false;
  }
};

export interface CoordinatorMove {
  readonly kind: "run" | "ask";
  readonly stage: string | null;
  readonly brief: string;
  readonly reason: string;
  readonly ownerReason?: "business-rule";
}

/** Whether the prompt is a coordinator turn's brief rather than a stage's. */
export const isCoordinatorBrief = (text: string) =>
  text.includes("## Your move") &&
  (text.includes("You may choose:") || text.includes("You may choose any of:"));

/** The scripted coordinator move for a brief: the default next stage unless a marker says. */
export function scriptedMove(text: string): CoordinatorMove {
  const fallback = /Default next stage: `([^`]+)`/.exec(text)?.[1] ?? null;
  // The Foreman's brief (D43) always has its record, which says when no stage has run yet.
  const firstDecision = text.includes("## The run record")
    ? text.includes("No stage has run yet.")
    : !text.includes("## Results so far");
  const question = /\[replay:question:([^\]]+)\]/i.exec(text)?.[1]?.trim();
  if (question !== undefined && firstDecision && !text.includes("## The owner's answers")) {
    return {
      kind: "ask",
      stage: null,
      brief: question,
      reason: "Replay coordinator asked on request: the task does not answer it.",
      ownerReason: "business-rule",
    };
  }
  if (text.includes("[replay:wrong-move]") && firstDecision) {
    return {
      kind: "run",
      stage: "replay-unknown-stage",
      brief: "",
      reason: "Replay coordinator chose a stage that does not exist, on request.",
    };
  }
  const skip = /`([^`]+)` \([^)]*\), which skips ([^;.]+)/.exec(text);
  if (text.includes("[replay:skip]") && skip !== null) {
    return {
      kind: "run",
      stage: skip[1]!,
      brief: "",
      reason: `Replay coordinator skipped ${skip[2]!.trim()} on request: a small, clear change.`,
    };
  }
  return {
    kind: "run",
    stage: fallback,
    brief: "",
    reason: "Replay coordinator took the default next stage.",
  };
}

/** Reads every JSON-RPC message from a JSON or SSE MCP response. */
async function mcpPayloads(response: Response): Promise<ReadonlyArray<unknown>> {
  const body = await response.text();
  if (body.trim().length === 0) return [];
  if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    return [JSON.parse(body)];
  }
  return body
    .split(/\r?\n\r?\n/)
    .map((event) =>
      event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n"),
    )
    .filter((data) => data.length > 0)
    .map((data) => JSON.parse(data) as unknown);
}

/** Calls one tool on T3's MCP server over Streamable HTTP; resolves to the tool result. */
async function callMcpTool(
  target: McpTarget,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ readonly isError: boolean; readonly text: string }> {
  let sessionId: string | null = null;
  let nextId = 1;
  const post = async (message: Record<string, unknown>) => {
    const response = await fetch(target.url, {
      method: "POST",
      headers: {
        ...target.headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
        ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    });
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    if (!response.ok) throw new Error(`MCP ${String(message.method)} HTTP ${response.status}`);
    return mcpPayloads(response);
  };
  const request = async (method: string, params: unknown) => {
    const id = nextId++;
    const payloads = await post({ id, method, params });
    const reply = payloads.map(record).find((payload) => payload?.id === id);
    if (reply === undefined || reply.error !== undefined) {
      throw new Error(`MCP ${method} failed: ${JSON.stringify(reply?.error ?? "no reply")}`);
    }
    return record(reply.result) ?? {};
  };
  try {
    await request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "t3-factory-replay", version: "1" },
    });
    await post({ method: "notifications/initialized" });
    const result = await request("tools/call", { name: tool, arguments: args });
    const text = (Array.isArray(result.content) ? result.content : [])
      .map((entry) => {
        const block = record(entry);
        return typeof block?.text === "string" ? block.text : "";
      })
      .join("\n");
    return { isError: result.isError === true, text };
  } finally {
    if (sessionId !== null) {
      await fetch(target.url, {
        method: "DELETE",
        headers: { ...target.headers, "mcp-session-id": sessionId },
      }).catch(() => undefined);
    }
  }
}

/** The JSON Schema T3 appended to the prompt, or undefined when no result is owed. */
function owedOutputSchema(text: string): unknown {
  const marker = text.lastIndexOf(`call the \`${OUTPUT_TOOL}\` tool`);
  if (marker === -1) return undefined;
  const line = text
    .slice(marker)
    .split("\n")
    .find((candidate) => candidate.trimStart().startsWith("{"));
  try {
    return line === undefined ? undefined : (JSON.parse(line) as unknown);
  } catch {
    return undefined;
  }
}

const isGitWorkTree = (cwd: string) => {
  try {
    return (
      NodeChildProcess.execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() === "true"
    );
  } catch {
    return false;
  }
};

function profileLines(profile: AgentProfile | undefined): ReadonlyArray<string> {
  if (profile === undefined) return [];
  const firstLine = (profile.instructions ?? "").split("\n")[0]?.trim() ?? "";
  return [
    `Profile: ${firstLine.length > 0 ? firstLine : "(no instructions)"}.`,
    `Profile tools: ${(profile.tools ?? []).join(", ") || "(default)"}.`,
  ];
}

function runAgent(): void {
  const sessions = new Map<string, Session>();
  const pendingAgentRequests = new Map<string, (result: unknown) => void>();
  let nextAgentRequestId = 1;

  const send = (message: JsonRpcMessage) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const update = (sessionId: string, sessionUpdate: Record<string, unknown>) =>
    send({ method: "session/update", params: { sessionId, update: sessionUpdate } });
  const agentRequest = (method: string, params: Record<string, unknown>, signal: AbortSignal) =>
    new Promise<unknown>((resolve) => {
      const id = nextAgentRequestId++;
      const onAbort = () => {
        pendingAgentRequests.delete(String(id));
        resolve({ outcome: { outcome: "cancelled" } });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      pendingAgentRequests.set(String(id), (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      });
      send({ id, method, params });
    });

  /** Asks to edit the change file and says what the client answered. */
  const attemptWrite = async (sessionId: string, session: Session, signal: AbortSignal) => {
    const toolCallId = `write-${NodeCrypto.randomUUID()}`;
    const path = NodePath.join(session.cwd, "replay-change.txt");
    const toolCall = {
      toolCallId,
      title: "Edit replay-change.txt",
      kind: "edit",
      status: "pending",
      locations: [{ path }],
      rawInput: { path, content: "replay write attempt\n" },
    };
    update(sessionId, { sessionUpdate: "tool_call", ...toolCall });
    const answer = await agentRequest(
      "session/request_permission",
      {
        sessionId,
        toolCall,
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
      signal,
    );
    const outcome = record(record(answer)?.outcome);
    const chosen = outcome?.outcome === "selected" ? String(outcome.optionId) : "cancelled";
    const allowed = chosen === "allow";
    if (allowed) NodeFS.appendFileSync(path, "replay write attempt\n");
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: allowed ? "completed" : "failed",
    });
    return `Write attempt: ${allowed ? "allowed" : chosen === "cancelled" ? "cancelled" : "refused"}.`;
  };

  const playPrompt = async (
    sessionId: string,
    session: Session,
    text: string,
    signal: AbortSignal,
  ) => {
    const notes: Array<string> = [...profileLines(session.profile)];
    const stage = stageTitleOf(text);
    const asks =
      (text.includes("[replay:write-attempt]") && session.mode === "plan") ||
      (text.includes("[replay:ask]") && /build/i.test(stage ?? ""));
    if (asks) {
      notes.push(await attemptWrite(sessionId, session, signal));
      if (signal.aborted) return;
    }
    if (stage !== undefined && /build/i.test(stage) && isGitWorkTree(session.cwd)) {
      NodeFS.appendFileSync(
        NodePath.join(session.cwd, "replay-change.txt"),
        `${stage} stage, prompt ${session.promptCount}\n`,
      );
      // A builder commits its work; nothing reaches the pull request uncommitted (D41).
      const committed = runShell(session.cwd)(
        "git add replay-change.txt && git commit -q --no-verify -m 'Replay build'",
      );
      notes.push(committed ? "Wrote and committed replay-change.txt." : "Wrote replay-change.txt.");
    }
    const reply: Array<string> = [];
    // `[replay:slow]` holds a Build turn long enough to stop the server in the middle of it.
    if (text.includes("[replay:slow]") && /build/i.test(stage ?? "")) {
      await new Promise((resolve) => setTimeout(resolve, 45_000));
    }
    if (owedOutputSchema(text) !== undefined) {
      const result = isCoordinatorBrief(text)
        ? scriptedMove(text)
        : isBreakdownBrief(text)
          ? scriptedBreakdown(text)
          : isFixerBrief(text)
            ? scriptedFix(text, runShell(session.cwd))
            : text.includes("You are the verifier of this task")
              ? scriptedVerification(text, (file, body) => NodeFS.writeFileSync(file, body))
              : text.includes("You review this task's whole run")
                ? scriptedReview(text, (file, body) => NodeFS.writeFileSync(file, body))
                : scriptedResult(text, notes);
      if (session.mcp === undefined) {
        reply.push("No t3-code MCP server reached this session, so no result was submitted.");
      } else {
        try {
          const submitted = await callMcpTool(session.mcp, OUTPUT_TOOL, {
            json: JSON.stringify(result),
          });
          reply.push(
            submitted.isError
              ? `T3 rejected the result: ${submitted.text}`
              : "kind" in result
                ? `Submitted move ${result.kind} ${result.stage ?? ""}.`.replace(" .", ".")
                : "tasks" in result
                  ? `Submitted a breakdown of ${result.tasks.length} tasks.`
                  : `Submitted outcome ${result.outcome}.`,
          );
        } catch (error) {
          reply.push(`Could not submit the result: ${(error as Error).message}`);
        }
      }
    }
    const message = [
      stage === undefined ? "Replay turn." : `Replay ${stage} stage.`,
      ...notes,
      ...reply,
    ].join(" ");
    for (const chunk of message.match(/\S+\s*/g) ?? [message]) {
      if (signal.aborted) return;
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: chunk },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  const handleRequest = async (message: JsonRpcMessage): Promise<unknown> => {
    const params = message.params ?? {};
    switch (message.method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: false, audio: false, embeddedContext: true },
            mcpCapabilities: { http: true, sse: false },
            _meta: { "t3code/agentProfiles": true },
          },
          authMethods: [],
          agentInfo: { name: "t3-factory-replay", version: "1" },
        };
      case "session/new":
      case "session/load": {
        // T3 starts one agent process per thread, so ids must be unique across processes.
        const sessionId =
          message.method === "session/load" ? String(params.sessionId) : NodeCrypto.randomUUID();
        const profile = record(record(params._meta)?.["t3code/agentProfile"]) as
          | AgentProfile
          | undefined;
        sessions.set(sessionId, {
          cwd: typeof params.cwd === "string" ? params.cwd : process.cwd(),
          mcp: t3McpTarget(params.mcpServers),
          profile,
          mode: "default",
          promptCount: 0,
          cancel: undefined,
        });
        return {
          ...(message.method === "session/new" ? { sessionId } : {}),
          models: {
            currentModelId: MODEL_ID,
            availableModels: [{ modelId: MODEL_ID, name: "Factory stage" }],
          },
          modes: {
            currentModeId: "default",
            availableModes: [
              { id: "default", name: "Default" },
              { id: "plan", name: "Plan" },
            ],
          },
        };
      }
      case "session/set_model":
        if (params.modelId !== MODEL_ID) {
          throw Object.assign(new Error(`Unknown model ${String(params.modelId)}`), {
            code: -32602,
          });
        }
        return {};
      case "session/set_mode": {
        const session = sessions.get(String(params.sessionId));
        if (session !== undefined) session.mode = String(params.modeId);
        return {};
      }
      case "session/prompt": {
        const sessionId = String(params.sessionId);
        const session = sessions.get(sessionId);
        if (session === undefined) throw new Error(`Unknown session ${sessionId}`);
        session.promptCount += 1;
        const controller = new AbortController();
        session.cancel = () => controller.abort();
        try {
          await playPrompt(sessionId, session, promptText(params.prompt), controller.signal);
        } finally {
          session.cancel = undefined;
        }
        return { stopReason: controller.signal.aborted ? "cancelled" : "end_turn" };
      }
      case "session/close":
        sessions.get(String(params.sessionId))?.cancel?.();
        sessions.delete(String(params.sessionId));
        return {};
      case "authenticate":
        return {};
      default:
        throw Object.assign(new Error(`Method not found: ${message.method}`), { code: -32601 });
    }
  };

  const input = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    if (line.trim().length === 0) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      process.stderr.write("factory replay agent ignored a line that is not JSON\n");
      return;
    }
    if (message.method === undefined) {
      const resolve = pendingAgentRequests.get(String(message.id));
      pendingAgentRequests.delete(String(message.id));
      resolve?.(message.result);
      return;
    }
    if (message.id === undefined || message.id === null) {
      if (message.method === "session/cancel") {
        sessions.get(String(message.params?.sessionId))?.cancel?.();
      }
      return;
    }
    const id = message.id;
    handleRequest(message).then(
      (result) => send({ id, result }),
      (error: Error & { code?: number }) =>
        send({ id, error: { code: error.code ?? -32603, message: error.message } }),
    );
  });
}

if (import.meta.main) runAgent();
