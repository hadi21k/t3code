import { createFileRoute } from "@tanstack/react-router";

import { readFactoryBoardSearch } from "../components/factory/factoryBoard.logic";
import { FACTORY_TASK_TABS, FactoryTaskPage } from "../components/factory/FactoryTaskPage";

export const Route = createFileRoute("/_chat/projects/$projectKey/factory/$number")({
  validateSearch: (raw: Record<string, unknown>) => ({
    ...readFactoryBoardSearch(raw),
    ...(FACTORY_TASK_TABS.includes(raw.tab as (typeof FACTORY_TASK_TABS)[number])
      ? { tab: raw.tab as (typeof FACTORY_TASK_TABS)[number] }
      : {}),
  }),
  component: FactoryTaskPage,
});
