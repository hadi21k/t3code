import { isMap, isNode, isScalar, isSeq, parse as parseYaml, parseDocument } from "yaml";

/**
 * The setup's project, workflow and check files as the setup screen edits them: read into plain
 * fields, and changed in place so comments, quoting and fields the screen does not edit stay.
 */

type Fields = Record<string, unknown>;

const isObj = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const names = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
const count = (value: unknown) => (typeof value === "number" ? value : null);

const fieldsOf = (content: string): Fields => {
  try {
    const value: unknown = parseYaml(content);
    return isObj(value) ? value : {};
  } catch {
    return {};
  }
};

export const FACTORY_PROJECT_PATH = "factory.yaml";
export const factoryWorkflowPath = (name: string) => `workflows/${name}.yaml`;

export function factoryChecksNameOf(path: string): string | null {
  return /^checks\/([a-z][a-z0-9-]{0,39})\.yaml$/.exec(path)?.[1] ?? null;
}

export interface FactoryProjectDraft {
  readonly workflow: string;
  readonly coordinator: string;
  readonly maxRuntimeMode: string;
  readonly autoStart: boolean;
  readonly backlogToReady: boolean;
  readonly model: { readonly instanceId: string; readonly model: string } | null;
  readonly timeout: string;
  readonly skills: ReadonlyArray<string>;
  /** Tool Room tools the project uses, each with the agents a changing one is granted to. */
  readonly tools: ReadonlyArray<{
    readonly name: string;
    readonly grantedTo: ReadonlyArray<string>;
  }>;
}

export function readFactoryProject(content: string): FactoryProjectDraft {
  const fields = fieldsOf(content);
  const permissions = isObj(fields.permissions) ? fields.permissions : {};
  const runs = isObj(fields.runs) ? fields.runs : {};
  const defaults = isObj(fields.defaults) ? fields.defaults : {};
  const model = isObj(defaults.model) ? defaults.model : null;
  return {
    workflow: text(fields.workflow),
    coordinator: isObj(fields.coordinator) ? text(fields.coordinator.agent) : "",
    maxRuntimeMode: text(permissions.maxRuntimeMode),
    autoStart: runs.autoStart !== false,
    backlogToReady: runs.backlogToReady === true,
    model: model === null ? null : { instanceId: text(model.instanceId), model: text(model.model) },
    timeout: text(defaults.timeout),
    skills: names(defaults.skills),
    tools: Object.entries(isObj(fields.tools) ? fields.tools : {}).map(([name, use]) => ({
      name,
      grantedTo: isObj(use) ? names(use.grantedTo) : [],
    })),
  };
}

export type FactoryStageKind = "agent" | "check" | "gate" | "pr";

export interface FactoryStageDraft {
  readonly name: string;
  readonly kind: FactoryStageKind | null;
  readonly title: string;
  readonly guidance: string;
  readonly next: ReadonlyArray<string>;
  readonly onFail: string;
  /** Agent stages: the agent that runs it. */
  readonly agent: string;
  /** Check stages: the checks it runs, by name. */
  readonly check: string;
  /** Agent and check stages: the coordinator may skip it. */
  readonly optional: boolean;
  /** Gates: whether it stops for the owner. */
  readonly enabled: boolean;
  /** Pull request stages: opened as a draft. */
  readonly draft: boolean;
}

export interface FactoryWorkflowDraft {
  readonly description: string;
  readonly start: string;
  readonly maxIterations: number | null;
  readonly retries: number | null;
  /** In the order the file lists them. */
  readonly stages: ReadonlyArray<FactoryStageDraft>;
}

const STAGE_KINDS: ReadonlyArray<FactoryStageKind> = ["agent", "check", "gate", "pr"];

export function readFactoryWorkflow(content: string): FactoryWorkflowDraft {
  const fields = fieldsOf(content);
  const limits = isObj(fields.limits) ? fields.limits : {};
  const stages = isObj(fields.stages) ? fields.stages : {};
  return {
    description: text(fields.description),
    start: text(fields.start),
    maxIterations: count(limits.maxIterations),
    retries: count(limits.retries),
    stages: Object.entries(stages).map(([name, value]) => {
      const stage = isObj(value) ? value : {};
      const kind = STAGE_KINDS.find((candidate) => candidate === stage.kind) ?? null;
      return {
        name,
        kind,
        title: text(stage.title),
        guidance: text(stage.guidance).trim(),
        next: names(stage.next),
        onFail: text(stage.onFail),
        agent: text(stage.agent),
        check: text(stage.check),
        optional: stage.optional === true,
        enabled: stage.enabled !== false,
        draft: stage.draft === true,
      };
    }),
  };
}

export interface FactoryCheckCommand {
  readonly name: string;
  readonly run: string;
  readonly timeout: string;
  /** False: reported on the task, never fails the stage. */
  readonly required: boolean;
  readonly env: Readonly<Record<string, string>>;
}

export interface FactoryChecksDraft {
  readonly description: string;
  readonly commands: ReadonlyArray<FactoryCheckCommand>;
}

export function readFactoryChecks(content: string): FactoryChecksDraft {
  const fields = fieldsOf(content);
  const commands = Array.isArray(fields.commands) ? fields.commands : [];
  return {
    description: text(fields.description),
    commands: commands.map((value) => {
      const command = isObj(value) ? value : {};
      const env = isObj(command.env) ? command.env : {};
      return {
        name: text(command.name),
        run: text(command.run),
        timeout: text(command.timeout),
        required: command.required !== false,
        env: Object.fromEntries(
          Object.entries(env).flatMap(([key, entry]) =>
            typeof entry === "string" ? [[key, entry]] : [],
          ),
        ),
      };
    }),
  };
}

/** One change to a YAML file: the value at a path, or `undefined` to remove it. */
export interface FactoryYamlEdit {
  readonly path: ReadonlyArray<string | number>;
  readonly value: unknown;
}

/**
 * Applies the edits to the file's text in place. An unchanged value keeps its node, and with it
 * its comments and quoting. Null when the text is not a YAML map the screen can edit.
 */
export function editFactoryYaml(
  content: string,
  edits: ReadonlyArray<FactoryYamlEdit>,
): string | null {
  const document = parseDocument(content);
  if (document.errors.length > 0 || !isMap(document.contents)) return null;
  let changed = false;
  try {
    changed = applyEdits(document, edits);
  } catch {
    // A key on the path holds a value where a map is needed (`runs:` left empty, say).
    return null;
  }
  if (!changed) return content;
  // No line width: a long value nobody touched is never folded onto a new line.
  return document.toString({ flowCollectionPadding: false, lineWidth: 0 });
}

function applyEdits(
  document: ReturnType<typeof parseDocument>,
  edits: ReadonlyArray<FactoryYamlEdit>,
): boolean {
  let changed = false;
  for (const edit of edits) {
    if (edit.value === undefined) {
      if (document.hasIn(edit.path)) {
        document.deleteIn(edit.path);
        changed = true;
      }
      continue;
    }
    const current: unknown = document.getIn(edit.path);
    const plain = isNode(current) ? current.toJSON() : current;
    if (JSON.stringify(plain) === JSON.stringify(edit.value)) continue;
    const node = document.createNode(edit.value);
    // Lists of names stay on one line, as the format's examples write them.
    if (isSeq(node) && node.items.every((item) => isScalar(item))) node.flow = true;
    document.setIn(edit.path, node);
    changed = true;
  }
  return changed;
}

/**
 * The edits that set whether a project uses a Tool Room tool and whom it is granted to (null
 * stops using it): the narrowest that applies. A bare `name:` or `tools:` holds no map to edit
 * inside, so it is written whole; anything else keeps its comments and list style.
 */
export function factoryToolUseEdits(
  content: string,
  name: string,
  use: { readonly grantedTo: ReadonlyArray<string> } | null,
): ReadonlyArray<FactoryYamlEdit> {
  const entryOf = (grantedTo: ReadonlyArray<string>) =>
    grantedTo.length === 0 ? {} : { grantedTo: [...grantedTo] };
  const used = readFactoryProject(content).tools;
  const next = [
    ...used.filter((tool) => tool.name !== name),
    ...(use === null ? [] : [{ name, grantedTo: use.grantedTo }]),
  ];
  const candidates: ReadonlyArray<ReadonlyArray<FactoryYamlEdit>> = [
    ...(use !== null && used.some((tool) => tool.name === name)
      ? [
          [
            {
              path: ["tools", name, "grantedTo"],
              value: use.grantedTo.length === 0 ? undefined : [...use.grantedTo],
            },
          ],
        ]
      : []),
    [{ path: ["tools", name], value: use === null ? undefined : entryOf(use.grantedTo) }],
    [
      {
        path: ["tools"],
        value:
          next.length === 0
            ? undefined
            : Object.fromEntries(next.map((tool) => [tool.name, entryOf(tool.grantedTo)])),
      },
    ],
  ];
  return (
    candidates.find((candidate) => editFactoryYaml(content, candidate) !== null) ??
    candidates[candidates.length - 1]!
  );
}
