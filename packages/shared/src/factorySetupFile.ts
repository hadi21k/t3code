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
  /** An objective's checkpoints (D47); on unless the setup turns one off. */
  readonly approveBreakdown: boolean;
  readonly milestoneReview: boolean;
  readonly model: { readonly instanceId: string; readonly model: string } | null;
  readonly timeout: string;
  readonly skills: ReadonlyArray<string>;
}

export function readFactoryProject(content: string): FactoryProjectDraft {
  const fields = fieldsOf(content);
  const permissions = isObj(fields.permissions) ? fields.permissions : {};
  const runs = isObj(fields.runs) ? fields.runs : {};
  const objectives = isObj(fields.objectives) ? fields.objectives : {};
  const defaults = isObj(fields.defaults) ? fields.defaults : {};
  const model = isObj(defaults.model) ? defaults.model : null;
  return {
    workflow: text(fields.workflow),
    coordinator: isObj(fields.coordinator) ? text(fields.coordinator.agent) : "",
    maxRuntimeMode: text(permissions.maxRuntimeMode),
    autoStart: runs.autoStart !== false,
    backlogToReady: runs.backlogToReady === true,
    approveBreakdown: objectives.approveBreakdown !== false,
    milestoneReview: objectives.milestoneReview !== false,
    model: model === null ? null : { instanceId: text(model.instanceId), model: text(model.model) },
    timeout: text(defaults.timeout),
    skills: names(defaults.skills),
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
  /** Agent stages: it judges every acceptance criterion. */
  readonly criteriaRequired: boolean;
  /** Agent stages: a verifier's run, before or after the change; empty for any other. */
  readonly verify: string;
  /** Agent stages: it reviews the whole run (D42). */
  readonly review: boolean;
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
        criteriaRequired: stage.criteria === "required",
        verify: text(stage.verify),
        review: stage.review === true,
      };
    }),
  };
}

export interface FactoryCheckCommand {
  readonly name: string;
  readonly run: string;
  readonly timeout: string;
  /** Where the check came from, in words (D55); empty when it does not say. */
  readonly source: string;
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
        source: text(command.source),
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

/**
 * The workflow with a stage that runs the checks `check` after the stage that builds: the one
 * the pull request sends review comments back to. On failure the work goes back to it. The text
 * unchanged when a stage already runs checks; null when there is no such building stage.
 */
export function withFactoryCheckStage(content: string, check: string): string | null {
  const workflow = readFactoryWorkflow(content);
  if (workflow.stages.some((stage) => stage.kind === "check")) return content;
  const builder = workflow.stages.find(
    (stage) => stage.name === workflow.stages.find((pr) => pr.kind === "pr")?.next[0],
  );
  if (builder === undefined || builder.kind !== "agent") return null;
  const taken = new Set(workflow.stages.map((stage) => stage.name));
  let name = "checks";
  for (let k = 2; taken.has(name); k++) name = `checks-${k}`;
  const edited = editFactoryYaml(content, [
    {
      path: ["stages", name],
      value: {
        kind: "check",
        title: "Checks",
        check,
        next: [...builder.next.filter((next) => next !== builder.name), builder.name],
        onFail: builder.name,
      },
    },
    { path: ["stages", builder.name, "next"], value: [name] },
  ]);
  if (edited === null) return null;
  // Listed right after the stage that builds, as it runs: the order the workflow reads in.
  const document = parseDocument(edited);
  const stages = document.get("stages", true);
  if (!isMap(stages)) return edited;
  const keyOf = (item: (typeof stages.items)[number]) =>
    isScalar(item.key) ? String(item.key.value) : String(item.key);
  const added = stages.items.findIndex((item) => keyOf(item) === name);
  const [pair] = stages.items.splice(added, 1);
  const after = stages.items.findIndex((item) => keyOf(item) === builder.name);
  if (pair === undefined || after === -1) return edited;
  stages.items.splice(after + 1, 0, pair);
  return document.toString({ flowCollectionPadding: false, lineWidth: 0 });
}

export type FactoryReviewRisk = "low" | "medium" | "high";
export interface FactoryReviewModel {
  readonly instanceId: string;
  readonly model: string;
}

/** The review's model by the task's risk; null for a risk the project leaves to the reviewer's own. */
export function readFactoryReviewModels(
  content: string,
): Readonly<Record<FactoryReviewRisk, FactoryReviewModel | null>> {
  const review = fieldsOf(content).review;
  const models = isObj(review) && isObj(review.models) ? review.models : {};
  const modelOf = (value: unknown) =>
    isObj(value) ? { instanceId: text(value.instanceId), model: text(value.model) } : null;
  return { low: modelOf(models.low), medium: modelOf(models.medium), high: modelOf(models.high) };
}

/**
 * The project file with one risk's review model set or, with null, cleared. A model that changes
 * drops its options, which belong to the model they were written for. Clearing the last risk
 * removes the whole block. Null when the text is not a map the screen can edit.
 */
export function withFactoryReviewModel(
  content: string,
  risk: FactoryReviewRisk,
  model: FactoryReviewModel | null,
): string | null {
  if (model === null) {
    const others = Object.entries(readFactoryReviewModels(content)).filter(
      ([key, value]) => key !== risk && value !== null,
    );
    return editFactoryYaml(
      content,
      others.length === 0
        ? [{ path: ["review"], value: undefined }]
        : [{ path: ["review", "models", risk], value: undefined }],
    );
  }
  const held = readFactoryReviewModels(content)[risk];
  const same = held?.instanceId === model.instanceId && held.model === model.model;
  return editFactoryYaml(content, [
    ...(same ? [] : [{ path: ["review", "models", risk, "options"], value: undefined }]),
    { path: ["review", "models", risk, "instanceId"], value: model.instanceId },
    { path: ["review", "models", risk, "model"], value: model.model },
  ]);
}

/** Who merges the project's pull requests (D48), and the risks the factory may merge itself. */
export interface FactoryMergeSettings {
  readonly level: 1 | 2 | 3;
  readonly allowRisks: ReadonlyArray<FactoryReviewRisk>;
}

const MERGE_RISKS: ReadonlyArray<FactoryReviewRisk> = ["low", "medium", "high"];

/** The project's merge settings; level 1 and no risk allowed when the setup says nothing. */
export function readFactoryMerge(content: string | null): FactoryMergeSettings {
  const merge = content === null ? undefined : fieldsOf(content).merge;
  const fields = isObj(merge) ? merge : {};
  const level = fields.level === 2 || fields.level === 3 ? fields.level : 1;
  const listed = names(fields.allowRisks);
  return { level, allowRisks: MERGE_RISKS.filter((risk) => listed.includes(risk)) };
}

export const FACTORY_EVIDENCE_PATH = "evidence.yaml";

/** One rule of a project's evidence policy (D41): what proof a kind of change needs. */
export interface FactoryEvidenceRule {
  readonly name: string;
  readonly when: string;
  readonly needs: ReadonlyArray<string>;
}

export function readFactoryEvidence(content: string | null): ReadonlyArray<FactoryEvidenceRule> {
  const fields = content === null ? {} : fieldsOf(content);
  const rules = Array.isArray(fields.rules) ? fields.rules : [];
  return rules.map((value) => {
    const rule = isObj(value) ? value : {};
    return { name: text(rule.name), when: text(rule.when), needs: names(rule.needs) };
  });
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

const DOCKER_PREFIX =
  'docker run --rm --init -e FACTORY_OWNER="$(id -u):$(id -g)" -v "$PWD:$PWD" -w "$PWD" ';
const DOCKER_SUFFIX = '\nstatus=$?\nchown -R "$FACTORY_OWNER" "$PWD"\nexit $status';

/**
 * A check command run in a tool's Docker image, in the same folder, its files given back to the
 * instance's user when it ends: how an instance without the tool runs a project's own command
 * (D37, D55). Nothing is installed into the project or onto the instance. `--init` lets the
 * container stop when the check is stopped, as an attached `docker run` passes the signal on.
 */
export function factoryDockerRun(image: string, run: string): string {
  if (!isFactoryDockerImage(image)) throw new Error(`Not a Docker image name: ${image}`);
  const script = `${run}${DOCKER_SUFFIX}`;
  return `${DOCKER_PREFIX}'${image}' sh -c '${script.replaceAll("'", `'\\''`)}'`;
}

/** An image reference a check may run in: a name, tag or digest, never a shell word or option. */
export const isFactoryDockerImage = (text: string) =>
  /^[a-z0-9][a-z0-9._/:@-]{0,199}$/i.test(text) && !text.includes("..");

/** The image and the project's own command of a check `factoryDockerRun` wrote; null otherwise. */
export function factoryDockerRunOf(
  text: string,
): { readonly image: string; readonly run: string } | null {
  if (!text.startsWith(DOCKER_PREFIX)) return null;
  const rest = text.slice(DOCKER_PREFIX.length);
  const match = /^'([^']+)' sh -c '([\s\S]*)'$/.exec(rest);
  if (match === null) return null;
  const script = match[2]!.replaceAll(`'\\''`, "'");
  if (!script.endsWith(DOCKER_SUFFIX)) return null;
  return { image: match[1]!, run: script.slice(0, -DOCKER_SUFFIX.length) };
}
