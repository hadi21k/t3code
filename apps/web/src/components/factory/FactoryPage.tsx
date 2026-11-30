import { type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import { Navigate, useParams, useSearch } from "@tanstack/react-router";
import { ChevronDownIcon, WifiOffIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import type { ReactNode } from "react";

import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { Button } from "~/components/ui/button";
import { Empty, EmptyHeader, EmptyTitle } from "~/components/ui/empty";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SidebarInset } from "~/components/ui/sidebar";
import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useProjects, useServerConfigs } from "~/state/entities";
import { useEnvironment } from "~/state/environments";

import type { FactoryProjectChoice } from "./factoryBoard.logic";
import { useFactoryEnvironmentIds } from "./useFactoryEnvironmentIds";

export type FactoryPageTarget =
  | { readonly kind: "loading" }
  /** The factory is off for this project's environment: the address means what it did before. */
  | { readonly kind: "off"; readonly projectKey: string }
  | { readonly kind: "missing" }
  | {
      readonly kind: "ready";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly projectKey: string;
      readonly title: string;
      /** The connection to the environment is down; the last data stays on screen. */
      readonly offline: boolean;
      readonly instanceLabel: string;
    };

/** Which project and environment a factory address names, and whether the factory is on there. */
export function useFactoryPageTarget(): FactoryPageTarget {
  const params = useParams({ strict: false }) as { readonly projectKey?: string };
  const search = useSearch({ strict: false }) as { readonly env?: string };
  const projects = useProjects();
  const configs = useServerConfigs();
  const projectKey = params.projectKey ?? "";
  const project =
    projects.find(
      (candidate) =>
        candidate.id === projectKey &&
        (search.env === undefined || candidate.environmentId === search.env),
    ) ?? null;
  const environment = useEnvironment(project?.environmentId ?? null);
  if (project === null) {
    // Projects arrive with each environment's first snapshot.
    return projects.length === 0 ? { kind: "loading" } : { kind: "missing" };
  }
  const config = configs.get(project.environmentId);
  if (config === undefined || config === null) return { kind: "loading" };
  if (config.settings.factoryEnabled !== true) return { kind: "off", projectKey };
  return {
    kind: "ready",
    environmentId: project.environmentId,
    projectId: project.id,
    projectKey,
    title: project.title,
    offline: environment?.connection.phase !== "connected",
    instanceLabel: environment?.label ?? "",
  };
}

function FactoryProjectSwitcher({
  current,
  onPick,
}: {
  readonly current: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly title: string;
  };
  readonly onPick: (project: FactoryProjectChoice) => void;
}) {
  const gt = useGT();
  const projects = useProjects();
  const factoryEnvironmentIds = useFactoryEnvironmentIds();
  const choices = projects.filter(
    (project) =>
      project.isScratch !== true && factoryEnvironmentIds.includes(project.environmentId),
  );
  if (choices.length < 2)
    return <span className="truncate text-muted-foreground">{current.title}</span>;
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="xs" variant="ghost-muted" aria-label={gt("Switch project")} />}
      >
        <span className="truncate">{current.title}</span>
        <ChevronDownIcon />
      </MenuTrigger>
      <MenuPopup align="start">
        {choices.map((project) => (
          <MenuItem
            key={`${project.environmentId}:${project.id}`}
            disabled={
              project.id === current.projectId && project.environmentId === current.environmentId
            }
            onClick={() => onPick(project)}
          >
            {project.title}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

/** The frame every factory page shares: header, reconnecting banner, and the page's states. */
export function FactoryPage({
  target,
  crumbs,
  toolbar,
  onPickProject,
  children,
}: {
  readonly target: FactoryPageTarget;
  readonly crumbs?: ReactNode;
  readonly toolbar?: ReactNode;
  readonly onPickProject?: (project: FactoryProjectChoice) => void;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  if (target.kind === "off") {
    return (
      <Navigate
        to="/settings/projects"
        search={{ project: target.projectKey, machine: undefined }}
        replace
      />
    );
  }
  return (
    <SidebarInset
      {...workspaceAreaProps("factory", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt("Factory breadcrumb")}>
            {crumbs ??
              (target.kind === "ready" ? (
                <>
                  <WorkspaceBreadcrumbItem>
                    {onPickProject === undefined ? (
                      <span className="truncate text-muted-foreground">{target.title}</span>
                    ) : (
                      <FactoryProjectSwitcher current={target} onPick={onPickProject} />
                    )}
                  </WorkspaceBreadcrumbItem>
                  <WorkspaceBreadcrumbSeparator />
                  <WorkspaceBreadcrumbItem current>
                    <h1 className="truncate">
                      <T context="page title, the software factory board">Factory</T>
                    </h1>
                  </WorkspaceBreadcrumbItem>
                </>
              ) : (
                <WorkspaceBreadcrumbItem current>
                  <h1 className="truncate">
                    <T context="page title, the software factory board">Factory</T>
                  </h1>
                </WorkspaceBreadcrumbItem>
              ))}
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        {target.kind === "ready" && target.offline ? (
          <div
            role="status"
            className="flex shrink-0 items-center gap-2 border-b bg-warning/8 px-5 py-2 font-medium text-sm text-warning-foreground"
          >
            <WifiOffIcon aria-hidden className="size-4" />
            <T>
              Reconnecting to <Var>{target.instanceLabel}</Var>. Tasks keep running there; the board
              catches up when the connection is back.
            </T>
          </div>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {/* Six fixed columns are wider than a reading page, so the board takes the full width. */}
          <div className="flex min-h-full flex-col gap-4 px-5 pt-4 pb-6">
            {toolbar}
            {target.kind === "missing" ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>
                    <T>This project is not on any connected environment.</T>
                  </EmptyTitle>
                </EmptyHeader>
              </Empty>
            ) : (
              children
            )}
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}
