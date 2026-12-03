import { createFileRoute } from "@tanstack/react-router";

import { readFactoryBoardSearch } from "../components/factory/factoryBoard.logic";
import { FactoryReportsPage } from "../components/factory/FactoryReportsPage";

export const Route = createFileRoute("/_chat/projects/$projectKey/factory/reports")({
  validateSearch: readFactoryBoardSearch,
  component: FactoryReportsPage,
});
