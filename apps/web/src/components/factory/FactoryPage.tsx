import { type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import { Link, Navigate, useParams, useSearch } from "@tanstack/react-router";
import { SquareKanbanIcon, WifiOffIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { createContext, type ReactNode, useState } from "react";

import { FileSurfaceNotice } from "~/components/files/fileSurfaceChrome";
import { ProjectFavicon } from "~/components/ProjectFavicon";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "~/components/WorkspaceBreadcrumb";
import {
  WorkspacePageContainer,
  type WorkspacePageWidth,
} from "~/components/WorkspacePageContainer";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { Badge } from "~/components/ui/badge";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "~/components/ui/combobox";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { InlineButton } from "~/components/ui/button";
import { SidebarInset } from "~/components/ui/sidebar";
import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useProjects, useServerConfigs } from "~/state/entities";
import { useEnvironment, useEnvironments } from "~/state/environments";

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
  const { environments } = useEnvironments();
  const factoryEnvironmentIds = useFactoryEnvironmentIds();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const choices = projects.filter(
    (project) =>
      project.isScratch !== true && factoryEnvironmentIds.includes(project.environmentId),
  );
  if (choices.length < 2) return <WorkspaceBreadcrumbText>{current.title}</WorkspaceBreadcrumbText>;
  const keyOf = (project: { environmentId: EnvironmentId; id: ProjectId }) =>
    `${project.environmentId}:${project.id}`;
  const byKey = new Map(choices.map((project) => [keyOf(project), project]));
  const spansEnvironments = new Set(choices.map((project) => project.environmentId)).size > 1;
  const labelOf = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ?? "";
  const items = choices.map((project) => keyOf(project));
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? items.filter((key) => byKey.get(key)?.title.toLowerCase().includes(needle))
    : items;
  return (
    <Combobox
      items={items}
      filteredItems={filtered}
      autoHighlight
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setQuery("");
      }}
      value={keyOf({ environmentId: current.environmentId, id: current.projectId })}
      onValueChange={(key) => {
        const project = typeof key === "string" ? byKey.get(key) : undefined;
        setOpen(false);
        if (project === undefined || key === keyOf({ ...current, id: current.projectId })) return;
        onPick(project);
      }}
    >
      <ComboboxTrigger
        render={<InlineButton tone="picker" aria-label={gt("Switch project")} />}
        className="min-w-0 max-w-full"
      >
        <WorkspaceBreadcrumbText>{current.title}</WorkspaceBreadcrumbText>
      </ComboboxTrigger>
      <ComboboxPopup align="start" className="w-72 overflow-hidden">
        <ComboboxSearchInput
          aria-label={gt("Search projects")}
          placeholder={gt("Search projects...")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxEmpty>
          <T>No matching projects.</T>
        </ComboboxEmpty>
        <ComboboxList>
          {(key: string) => {
            const project = byKey.get(key);
            if (project === undefined) return null;
            return (
              <ComboboxItem key={key} value={key}>
                <ProjectFavicon project={project} className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate text-sm">{project.title}</span>
                {spansEnvironments ? (
                  <Badge variant="outline" size="sm">
                    {labelOf(project.environmentId)}
                  </Badge>
                ) : null}
              </ComboboxItem>
            );
          }}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

/** The frame every factory page shares: header, reconnecting banner, and the page's states. */
/** The row a factory page's side panel sits in, which the panel measures its width against. */
export const FactoryPageLayout = createContext<HTMLElement | null>(null);

export function FactoryPage({
  target,
  page,
  width,
  toolbar,
  headerActions,
  onPickProject,
  children,
  panel,
}: {
  readonly target: FactoryPageTarget;
  /** A page under the board (a task, Setup): its crumb, after a link back to the board. */
  readonly page?: ReactNode;
  /** A reading page's width; the board leaves it out and takes the full width. */
  readonly width?: WorkspacePageWidth;
  readonly toolbar?: ReactNode;
  /** The header's right side, where T3 Code's pages put their page actions and panel toggle. */
  readonly headerActions?: ReactNode;
  readonly onPickProject?: (project: FactoryProjectChoice) => void;
  readonly children?: ReactNode;
  /** T3 Code's right panel beside the page, as the issues page places its own. */
  readonly panel?: ReactNode;
}) {
  const [layout, setLayout] = useState<HTMLDivElement | null>(null);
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
  const factoryTitle = <T context="page title, the software factory board">Factory</T>;
  const body = (
    <>
      {toolbar}
      {target.kind === "missing" ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <SquareKanbanIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Project not found</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Connect the environment this project is on to see its factory.</T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        children
      )}
    </>
  );
  return (
    <SidebarInset
      {...workspaceAreaProps("factory", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div ref={setLayout} className="relative flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
          <WorkspacePageHeader electron={isElectron} className="relative bg-background">
            <WorkspaceBreadcrumb ariaLabel={gt("Factory breadcrumb")}>
              {target.kind === "ready" ? (
                <>
                  <WorkspaceBreadcrumbItem>
                    {onPickProject === undefined ? (
                      <WorkspaceBreadcrumbText>{target.title}</WorkspaceBreadcrumbText>
                    ) : (
                      <FactoryProjectSwitcher current={target} onPick={onPickProject} />
                    )}
                  </WorkspaceBreadcrumbItem>
                  <WorkspaceBreadcrumbSeparator>
                    <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                  </WorkspaceBreadcrumbSeparator>
                </>
              ) : null}
              <WorkspaceBreadcrumbItem current={page === undefined}>
                {page !== undefined && target.kind === "ready" ? (
                  <Link
                    to="/projects/$projectKey/factory"
                    params={{ projectKey: target.projectKey }}
                    search={{ env: target.environmentId }}
                    className="inline-flex min-w-0 max-w-full items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <WorkspaceBreadcrumbText>{factoryTitle}</WorkspaceBreadcrumbText>
                  </Link>
                ) : (
                  <h1 className="truncate">{factoryTitle}</h1>
                )}
              </WorkspaceBreadcrumbItem>
              {page === undefined ? null : (
                <>
                  <WorkspaceBreadcrumbSeparator>
                    <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                  </WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbItem current className="min-w-10">
                    {page}
                  </WorkspaceBreadcrumbItem>
                </>
              )}
            </WorkspaceBreadcrumb>
            {headerActions === undefined ? null : (
              <>
                <div className="min-w-0 flex-1" />
                <div
                  className="flex items-center gap-1 [-webkit-app-region:no-drag]"
                  data-workspace-titlebar-controls
                >
                  {headerActions}
                </div>
              </>
            )}
          </WorkspacePageHeader>
          {target.kind === "ready" && target.offline ? (
            <FileSurfaceNotice>
              <span className="flex items-center gap-2">
                <WifiOffIcon aria-hidden className="size-3.5 shrink-0" />
                <T>
                  Reconnecting to <Var>{target.instanceLabel}</Var>. Tasks keep running there; the
                  board catches up when the connection is back.
                </T>
              </span>
            </FileSurfaceNotice>
          ) : null}
          <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
            {width === undefined ? (
              // Six fixed columns are wider than a reading page, so the board takes the full width.
              <div className="flex min-h-full flex-col gap-4 px-5 pt-4 pb-6">{body}</div>
            ) : (
              <WorkspacePageContainer width={width} className="min-h-full gap-4">
                {body}
              </WorkspacePageContainer>
            )}
          </div>
        </div>
        <FactoryPageLayout value={layout}>{panel}</FactoryPageLayout>
      </div>
    </SidebarInset>
  );
}
