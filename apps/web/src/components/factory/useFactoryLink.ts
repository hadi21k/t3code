import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";

import { useProjects } from "~/state/entities";

import { pickFactoryProject } from "./factoryBoard.logic";
import { useFactoryEnvironmentIds } from "./useFactoryEnvironmentIds";

/**
 * Opens the factory board of the project on screen, or of the first project whose environment
 * has the factory on. Null while no environment has it on, so nothing about the factory shows.
 */
export function useFactoryLink(
  onScreen: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId } | null = null,
): (() => Promise<void>) | null {
  const navigate = useNavigate();
  const project = pickFactoryProject(useProjects(), useFactoryEnvironmentIds(), onScreen);
  if (project === null) return null;
  return () =>
    navigate({
      to: "/projects/$projectKey/factory",
      params: { projectKey: project.id },
      search: { env: project.environmentId },
    });
}
