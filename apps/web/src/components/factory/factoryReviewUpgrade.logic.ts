import {
  editFactoryYaml,
  FACTORY_PROJECT_PATH,
  readFactoryReviewModels,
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

/**
 * The files an older setup changes to adopt the whole-run review, or null when it needs no
 * notice: a stage already reviews the whole run, or none of its stages is a reviewer. Comments
 * and every other field stay as written.
 */
export function factoryReviewUpgrade(
  files: ReadonlyArray<SetupFile>,
): ReadonlyArray<SetupFile> | null {
  const workflows = files
    .filter((file) => WORKFLOW_PATH.test(file.path))
    .map((file) => ({ file, stages: readFactoryWorkflow(file.content).stages }));
  if (workflows.some(({ stages }) => stages.some((stage) => stage.review))) return null;
  const reviewers = workflows.flatMap(({ file, stages }) =>
    stages
      .filter(
        (stage) =>
          stage.kind === "agent" &&
          stage.verify.length === 0 &&
          (stage.name === "review" || stage.criteriaRequired),
      )
      .map((stage) => ({ file, name: stage.name })),
  );
  const target = reviewers.find((entry) => entry.name === "review") ?? reviewers[0];
  if (target === undefined) return null;

  const workflow = editFactoryYaml(target.file.content, [
    { path: ["stages", target.name, "review"], value: true },
    { path: ["stages", target.name, "interactionMode"], value: undefined },
  ]);
  if (workflow === null) return null;
  const changes: SetupFile[] = [{ path: target.file.path, content: workflow }];

  const project = files.find((file) => file.path === FACTORY_PROJECT_PATH);
  const models =
    project === undefined ? null : Object.values(readFactoryReviewModels(project.content));
  if (project !== undefined && models !== null && models.every((model) => model === null)) {
    const settings = editFactoryYaml(project.content, [
      { path: ["review", "models"], value: REVIEW_MODELS },
    ]);
    if (settings !== null) changes.push({ path: project.path, content: settings });
  }
  return changes;
}
