import { createFileRoute } from "@tanstack/react-router";

import { FactoryBoardPage } from "../components/factory/FactoryBoardPage";
import { readFactoryBoardSearch } from "../components/factory/factoryBoard.logic";

export const Route = createFileRoute("/_chat/projects/$projectKey/factory/")({
  validateSearch: readFactoryBoardSearch,
  component: FactoryBoardPage,
});
