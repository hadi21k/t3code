import {
  editFactoryYaml,
  FACTORY_PROJECT_PATH,
  readFactoryWorkflow,
} from "@t3tools/shared/factorySetupFile";

interface SetupFile {
  readonly path: string;
  readonly content: string;
}

const WORKFLOW_PATH = /^workflows\/[^/]+\.yaml$/;

const REVIEW_MODELS = {
  low: { instanceId: "claudeAgent", model: "claude-sonnet-5-5", options: { effort: "medium" } },
  medium: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: { effort: "high" } },
  high: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: { effort: "high" } },
};

// The file reader does not expose a stage's `review` or `criteria`, so each is asked of the
// editor: setting a value that is already held returns the text untouched.
const holds = (content: string, stage: string, key: string, value: unknown) =>
  editFactoryYaml(content, [{ path: ["stages", stage, key], value }]) === content;

/**
 * The files an older setup changes to adopt the whole-run review, or null when it needs no
 * notice: a stage already reviews the whole run, or none of its stages is a reviewer. Comments
 * and every other field stay as written.
 */
export function factoryReviewUpgrade(
  files: ReadonlyArray<SetupFile>,
): ReadonlyArray<SetupFile> | null {
  const workflows = files.filter((file) => WORKFLOW_PATH.test(file.path));
  const reviewers = workflows.flatMap((file) =>
    readFactoryWorkflow(file.content)
      .stages.filter(
        (stage) =>
          stage.kind === "agent" &&
          (stage.name === "review" ||
            (stage.agent !== "verifier" &&
              stage.name !== "verify" &&
              holds(file.content, stage.name, "criteria", "required"))),
      )
      .map((stage) => ({ file, name: stage.name })),
  );
  const reviewing = workflows.some((file) =>
    readFactoryWorkflow(file.content).stages.some((stage) =>
      holds(file.content, stage.name, "review", true),
    ),
  );
  const target = reviewers.find((entry) => entry.name === "review") ?? reviewers[0];
  if (reviewing || target === undefined) return null;

  const workflow = editFactoryYaml(target.file.content, [
    { path: ["stages", target.name, "review"], value: true },
    { path: ["stages", target.name, "interactionMode"], value: undefined },
  ]);
  if (workflow === null) return null;
  const changes: SetupFile[] = [{ path: target.file.path, content: workflow }];

  const project = files.find((file) => file.path === FACTORY_PROJECT_PATH);
  if (project !== undefined) {
    const hasBlock =
      editFactoryYaml(project.content, [{ path: ["review"], value: undefined }]) !==
      project.content;
    const settings = hasBlock
      ? null
      : editFactoryYaml(project.content, [{ path: ["review", "models"], value: REVIEW_MODELS }]);
    if (settings !== null) changes.push({ path: project.path, content: settings });
  }
  return changes;
}
