import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";

import { useProjects } from "~/state/entities";

import { pickFactoryProject } from "./factoryBoard.logic";
import { useFactoryEnvironmentIds } from "./useFactoryEnvironmentIds";

/**
 * Opens the factory board (or its reports) of the project on screen, or of the first project
 * whose environment has the factory on. Null while no environment has it on, so nothing about
 * the factory shows.
 */
export function useFactoryLink(
  onScreen: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId } | null = null,
  page: "board" | "reports" | "benchmarks" = "board",
): (() => Promise<void>) | null {
  const navigate = useNavigate();
  const project = pickFactoryProject(useProjects(), useFactoryEnvironmentIds(), onScreen);
  if (project === null) return null;
  const target = { params: { projectKey: project.id }, search: { env: project.environmentId } };
  return () =>
    page === "reports"
      ? navigate({ to: "/projects/$projectKey/factory/reports", ...target })
      : page === "benchmarks"
        ? navigate({ to: "/projects/$projectKey/factory/benchmarks", ...target })
        : navigate({ to: "/projects/$projectKey/factory", ...target });
}
