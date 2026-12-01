import { Document, isMap, isSeq, parse as parseYaml, parseDocument } from "yaml";

/** One `.factory/agents/<name>.md` file as the setup screen edits it. */
export interface FactoryAgentDraft {
  /** The role in one line (`description`). */
  readonly description: string;
  readonly model: { readonly instanceId: string; readonly model: string } | null;
  readonly runtimeMode: string;
  readonly interactionMode: string;
  readonly timeout: string;
  /** Only these built-in tools: the form written before `disallowedTools`. */
  readonly tools: ReadonlyArray<string>;
  /** Built-in tools taken away; every other tool of the instance stays. */
  readonly disallowedTools: ReadonlyArray<string>;
  readonly skills: ReadonlyArray<string>;
  readonly mcpServers: ReadonlyArray<string>;
  readonly canLaunch: ReadonlyArray<string>;
  /** The Markdown body: the agent thread's own system instructions. */
  readonly instructions: string;
}

type Fields = Record<string, unknown>;

const FRONT_MATTER = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n([\s\S]*))?$/;
const AGENT_PATH = /^agents\/([a-z][a-z0-9-]{0,39})\.md$/;
export const FACTORY_AGENT_NAME = /^[a-z][a-z0-9-]{0,39}$/;

const isObj = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const names = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

export const factoryAgentPath = (name: string) => `agents/${name}.md`;

export function factoryAgentNameOf(path: string): string | null {
  return AGENT_PATH.exec(path)?.[1] ?? null;
}

function split(content: string): { readonly fields: Fields; readonly body: string } {
  const match = FRONT_MATTER.exec(content);
  if (match === null) return { fields: {}, body: content };
  let fields: unknown;
  try {
    fields = parseYaml(match[1] ?? "");
  } catch {
    fields = {};
  }
  return { fields: isObj(fields) ? fields : {}, body: match[2] ?? "" };
}

export const EMPTY_FACTORY_AGENT: FactoryAgentDraft = {
  description: "",
  model: null,
  runtimeMode: "",
  interactionMode: "",
  timeout: "",
  tools: [],
  disallowedTools: [],
  skills: [],
  mcpServers: [],
  canLaunch: [],
  instructions: "",
};

/** Reads an agent file; fields the screen does not edit are kept by `writeFactoryAgent`. */
export function readFactoryAgent(content: string): FactoryAgentDraft {
  const { fields, body } = split(content);
  const model = isObj(fields.model) ? fields.model : null;
  return {
    description: text(fields.description),
    model: model === null ? null : { instanceId: text(model.instanceId), model: text(model.model) },
    runtimeMode: text(fields.runtimeMode),
    interactionMode: text(fields.interactionMode),
    timeout: text(fields.timeout),
    tools: names(fields.tools),
    disallowedTools: names(fields.disallowedTools),
    skills: names(fields.skills),
    mcpServers: names(fields.mcpServers),
    canLaunch: names(fields.canLaunch),
    instructions: body.replace(/^\r?\n/, ""),
  };
}

/**
 * Writes an agent file from the draft over its previous text. Empty values are left out so the
 * format's defaults apply; fields the screen does not edit (model options) are kept.
 */
export function writeFactoryAgent(draft: FactoryAgentDraft, previous = ""): string {
  const { fields } = split(previous);
  // Edits the previous front matter in place, so comments and untouched fields stay as written.
  const match = FRONT_MATTER.exec(previous);
  const parsed = match === null ? null : parseDocument(match[1] ?? "");
  const document =
    parsed !== null && parsed.errors.length === 0 && isMap(parsed.contents)
      ? parsed
      : new Document({});
  const set = (key: string, value: unknown, empty: boolean) => {
    if (empty) {
      document.delete(key);
      return;
    }
    // An unchanged value keeps its node, and with it its comments and quoting.
    if (JSON.stringify(fields[key]) === JSON.stringify(value)) return;
    const node = document.createNode(value);
    // Lists stay on one line, as the format's examples write them, so a save's diff stays small.
    if (isSeq(node)) node.flow = true;
    document.set(key, node);
  };
  set("description", draft.description, false);
  const model = draft.model;
  if (model === null || (model.instanceId === "" && model.model === "")) {
    document.delete("model");
  } else if (isMap(document.get("model", true))) {
    for (const key of ["instanceId", "model"] as const)
      if (document.getIn(["model", key]) !== model[key]) document.setIn(["model", key], model[key]);
  } else {
    // A model written another way (an alias, say) is replaced, keeping what it resolved to.
    const resolved = isObj(fields.model) ? fields.model : {};
    set("model", { ...resolved, instanceId: model.instanceId, model: model.model }, false);
  }
  set("runtimeMode", draft.runtimeMode, draft.runtimeMode === "");
  set("interactionMode", draft.interactionMode, draft.interactionMode === "");
  set("timeout", draft.timeout, draft.timeout.trim() === "");
  set("tools", [...draft.tools], draft.tools.length === 0);
  set("disallowedTools", [...draft.disallowedTools], draft.disallowedTools.length === 0);
  set("skills", [...draft.skills], draft.skills.length === 0);
  set("mcpServers", [...draft.mcpServers], draft.mcpServers.length === 0);
  set("canLaunch", [...draft.canLaunch], draft.canLaunch.length === 0);
  // No line width: a long value the user did not touch is never folded onto a new line.
  const front = document.toString({ flowCollectionPadding: false, lineWidth: 0 }).trimEnd();
  const body = draft.instructions.trimEnd();
  return `---\n${front}\n---\n\n${body}${body === "" ? "" : "\n"}`;
}

/** Who names an agent: stages, the coordinator, and agents that may launch it as a helper. */
export interface FactoryAgentUse {
  /** `fixer`: the agent named fixer, which runs when a stage's retries are spent. */
  readonly kind: "stage" | "coordinator" | "helper" | "fixer";
  /** The stage's title, or the launching agent's name. */
  readonly by: string;
}

export function factoryAgentUses(
  files: ReadonlyArray<{ readonly path: string; readonly content: string }>,
): ReadonlyMap<string, ReadonlyArray<FactoryAgentUse>> {
  const uses = new Map<string, Array<FactoryAgentUse>>();
  const add = (agent: string, use: FactoryAgentUse) => {
    const list = uses.get(agent) ?? [];
    list.push(use);
    uses.set(agent, list);
  };
  const yamlOf = (content: string): Fields => {
    try {
      const value: unknown = parseYaml(content);
      return isObj(value) ? value : {};
    } catch {
      return {};
    }
  };
  const factory = yamlOf(files.find((file) => file.path === "factory.yaml")?.content ?? "");
  if (isObj(factory.coordinator) && typeof factory.coordinator.agent === "string")
    add(factory.coordinator.agent, { kind: "coordinator", by: "coordinator" });
  const workflowPath = `workflows/${text(factory.workflow)}.yaml`;
  for (const file of files) {
    if (file.path === workflowPath) {
      const stages = yamlOf(file.content).stages;
      if (!isObj(stages)) continue;
      for (const [stage, value] of Object.entries(stages))
        if (isObj(value) && typeof value.agent === "string")
          add(value.agent, { kind: "stage", by: text(value.title) || stage });
      continue;
    }
    const launcher = factoryAgentNameOf(file.path);
    if (launcher === null) continue;
    if (launcher === "fixer") add("fixer", { kind: "fixer", by: "fixer" });
    for (const helper of readFactoryAgent(file.content).canLaunch)
      add(helper, { kind: "helper", by: launcher });
  }
  return uses;
}

/** Skill folders under `skills/`, by name. */
export function factorySkillNames(
  files: ReadonlyArray<{ readonly path: string }>,
): ReadonlyArray<string> {
  const skills = new Set<string>();
  for (const file of files) {
    const match = /^skills\/([a-z][a-z0-9-]{0,39})\/SKILL\.md$/.exec(file.path);
    if (match?.[1] !== undefined) skills.add(match[1]);
  }
  return [...skills].sort();
}

/** The editor field a loader problem points at, from its path in the agent's front matter. */
export type FactoryAgentField =
  | "description"
  | "model"
  | "runtimeMode"
  | "interactionMode"
  | "timeout"
  | "tools"
  | "disallowedTools"
  | "skills"
  | "mcpServers"
  | "canLaunch"
  | "instructions";

export function factoryAgentFieldOf(problem: {
  readonly code: string;
  readonly path?: string;
}): FactoryAgentField | null {
  if (problem.code === "empty-instructions") return "instructions";
  const head = problem.path?.split(/[.[]/)[0];
  switch (head) {
    case "description":
    case "model":
    case "runtimeMode":
    case "interactionMode":
    case "timeout":
    case "tools":
    case "disallowedTools":
    case "skills":
    case "mcpServers":
    case "canLaunch":
      return head;
    default:
      return null;
  }
}
